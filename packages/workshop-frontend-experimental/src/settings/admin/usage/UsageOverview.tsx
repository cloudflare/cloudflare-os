import type { ReactNode } from 'react'
import type { AdminUsageBlueprint, AdminUsageCount, AdminUsageOverview } from '@gadgets/workshop-shared/api'
import { cn } from '@cloudflare/kumo/utils'
import { SettingsCard, SettingsGroup } from '@gadgets/ui'
import { DailyChart } from '@/components/DailyChart'
import { formatTokenCount } from '@/components/usageFormat'
import {
  changeOf, comparesWithBefore, describeChange, firstRecordedDay, formatAxisMoney, formatChange, formatCompactCount, formatCount, formatDay, formatLongDay,
  formatMoney, formatShare, modelName, PURPOSE_DETAILS, PURPOSE_NAMES, savedPerCopy, UNKNOWN,
} from './usageFigures'
import { UsageHint } from './UsageHint'

// How a count moved, in a few characters, with the same in words for whatever reads it out.
const ChangeNote = ({ count, days, className }: { count: AdminUsageCount; days: number; className?: string }) => {
  const change = changeOf(count)
  return (
    <span className={cn('tabular-nums', className)}>
      <span aria-hidden="true">{formatChange(change)}</span>
      <span className="sr-only">{describeChange(change, days)}</span>
    </span>
  )
}

// A figure under a tile's headline, with its value at the line's end, as the audit's stats have them.
const Line = ({ label, children }: { label: ReactNode; children: ReactNode }) => (
  <div className="flex items-baseline justify-between gap-4 border-t border-kumo-line py-3 first:border-t-0">
    <dt className="min-w-0 text-kumo-subtle">{label}</dt>
    <dd className="flex shrink-0 items-baseline gap-2 text-kumo-default tabular-nums">{children}</dd>
  </div>
)

type TileProps = {
  title: string
  /** The figure the tile is for, large. */
  value: string
  /** What the figure counts, after it. */
  unit?: string
  /** How it moved from the window before, under it. */
  change?: AdminUsageCount
  /** What the figure is, in a line under it, where its title does not say. */
  note?: string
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
          <ChangeNote count={change} days={days} /> <span aria-hidden="true">vs previous {days} days</span>
        </p>
      )}
      {note && <p className="mt-0.5 text-sm text-kumo-subtle">{note}</p>}
    </section>
    <dl className="flex flex-col">{children}</dl>
  </SettingsCard>
)

// A share of the largest, as a bar under a row's name: the largest fills the row.
const Meter = ({ part, whole }: { part: number; whole: number }) => (
  <span aria-hidden="true" className="mt-1.5 block h-1.5 overflow-hidden rounded-full bg-kumo-contrast/6">
    <span className="block h-full rounded-full bg-kumo-badge-teal" style={{ width: `${whole > 0 ? Math.max(part > 0 ? 1.5 : 0, (part / whole) * 100) : 0}%` }} />
  </span>
)

// A card's own heading, over its rows, as the audit's "Most active admins" has it.
const CardTitle = ({ children }: { children: ReactNode }) => (
  <h3 className="border-b border-kumo-line py-4 font-medium text-kumo-default">{children}</h3>
)

/**
 * The deployment's usage over a window, at a glance: who used it, what it cost and what its
 * blueprints saved, each against the window before, then active people and spend by day, and
 * where the spend went, by model and by purpose.
 */
export const UsageOverview = ({ overview, blueprintList }: { overview: AdminUsageOverview; blueprintList?: AdminUsageBlueprint[] }) => {
  const { days, from, trackingSince, people, spend, blueprints, byDay } = overview
  // Against a window before that was not recorded all through, every change would read as growth.
  const compare = comparesWithBefore(from, days, trackingSince)
  const firstKnown = firstRecordedDay(byDay.map(({ day }) => day), trackingSince)
  const against = (count: AdminUsageCount) => (compare ? count : undefined)
  const perCopy = blueprintList && savedPerCopy(blueprintList)
  const dayLabels = byDay.map(({ day }) => formatDay(day))
  const dayNames = byDay.map(({ day }) => formatLongDay(day))
  const topModel = Math.max(0, ...spend.byModel.map(({ cost }) => cost))
  const topPurpose = Math.max(0, ...spend.byPurpose.map(({ cost }) => cost))

  return (
    <>
      {/* Side by side where the part is wide enough for all three. */}
      <div className="@container">
        <div className="grid gap-3 @2xl:grid-cols-3">
          <Tile title="People" value={formatCount(people.active.value)} unit="active" change={against(people.active)} days={days}>
            <Line label={<UsageHint hint="Started an agent turn">Builders</UsageHint>}>
              {compare && <ChangeNote count={people.builders} days={days} className="text-sm text-kumo-subtle" />}
              {formatCount(people.builders.value)}
            </Line>
            <Line label="New accounts">{formatCount(people.created.value)}</Line>
            <Line label="All accounts">{formatCount(people.total)}</Line>
          </Tile>
          <Tile title="Spend" value={formatMoney(spend.total.value)} change={against(spend.total)} days={days}>
            <Line label="This month so far">{formatMoney(spend.month.toDate)}</Line>
            <Line label="This month, projected">{formatMoney(spend.month.projected)}</Line>
            {spend.confirmed > 0 && (
              <Line label={<UsageHint hint="The rest is estimated from list prices">Priced by AI Gateway</UsageHint>}>{formatShare(spend.confirmed, spend.total.value)}</Line>
            )}
          </Tile>
          <Tile title="Blueprint savings" value={formatMoney(blueprints.saved)} unit="est." note="Build cost avoided, less adapting" days={days}>
            <Line label="Copies made">
              {compare && <ChangeNote count={blueprints.instantiations} days={days} className="text-sm text-kumo-subtle" />}
              {formatCount(blueprints.instantiations.value)}
            </Line>
            <Line label={<UsageHint hint="Over copies of blueprints whose build cost is known">Saved per copy</UsageHint>}>
              {perCopy === undefined ? UNKNOWN : formatMoney(perCopy)}
            </Line>
            <Line label="Blueprints used">
              {blueprintList ? formatCount(blueprintList.filter(({ instantiations }) => instantiations.value > 0).length) : UNKNOWN}
            </Line>
          </Tile>
        </div>
      </div>
      <SettingsGroup title="Active people" plain>
        <SettingsCard>
          <div className="py-4">
            <DailyChart
              aria-label="Active people and builders by day"
              kind="line"
              days={dayLabels}
              dayNames={dayNames}
              series={[
                { label: 'Active', values: byDay.map(({ active }) => active), tone: 'neutral' },
                { label: 'Builders', values: byDay.map(({ builders }) => builders), tone: 'info' },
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
              aria-label="Spend by day"
              kind="bar"
              days={dayLabels}
              dayNames={dayNames}
              series={[{ label: 'Spend', values: byDay.map(({ spend: cost }) => cost), tone: 'teal' }]}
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
                            <span className="shrink-0 text-kumo-default tabular-nums">{formatMoney(cost)}</span>
                          </div>
                          <Meter part={cost} whole={topModel} />
                          <p className="mt-1.5 text-sm text-kumo-subtle tabular-nums">
                            {formatCount(calls)} {calls === 1 ? 'call' : 'calls'} · {formatTokenCount(inputTokens)} in · {formatTokenCount(outputTokens)} out
                          </p>
                        </li>
                      ))}
                    </ul>
                  )}
            </SettingsCard>
            <SettingsCard>
              <CardTitle>By purpose</CardTitle>
              <ul aria-label="Spend by purpose" className="flex flex-col">
                {spend.byPurpose.map(({ purpose, cost }) => (
                  <li key={purpose} className="border-t border-kumo-line py-3 first:border-t-0">
                    <div className="flex items-baseline justify-between gap-4">
                      <span className="min-w-0 text-kumo-default">{PURPOSE_NAMES[purpose]}</span>
                      <span className="shrink-0 text-kumo-default tabular-nums">
                        <span className="me-2 text-sm text-kumo-subtle">{formatShare(cost, spend.total.value)}</span>
                        {formatMoney(cost)}
                      </span>
                    </div>
                    <Meter part={cost} whole={topPurpose} />
                    <p className="mt-1.5 text-sm text-kumo-subtle">{PURPOSE_DETAILS[purpose]}</p>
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
