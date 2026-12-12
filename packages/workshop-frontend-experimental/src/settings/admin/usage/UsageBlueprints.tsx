import type { AdminUsageBlueprint, AdminUsageOverview } from '@gadgets/workshop-shared/api'
import { cn } from '@cloudflare/kumo/utils'
import { Button, SettingsCard } from '@gadgets/ui'
import { MiniBars } from '@/components/MiniBars'
import { binned, binnedRanges, changeOf, describeChange, formatChange, formatCount, formatDay, formatMaybeMoney, formatMoney, UNKNOWN, windowDays } from './usageFigures'
import { UsageHint } from './UsageHint'
import { Figure, Summary } from './UsageSummary'
import { useUsageRead } from './useUsageRead'

// Shown in a column only where the list is wide enough for it.
const WIDE = 'hidden @xl:table-cell'
const HEADING = 'py-3 align-bottom text-sm font-normal text-kumo-subtle'

// Who a blueprint is by, as its row says it.
const byline = ({ author, bundled }: AdminUsageBlueprint) => (author ? author.name : bundled ? 'Built in' : UNKNOWN)

export type UsageBlueprintsProps = {
  days: number
  /** Each Refresh, which reads them again. */
  reloads: number
  /** The window's first day (YYYY-MM-DD). */
  from: string
  /** The window before was recorded all through, so that changes from it mean something. */
  compare: boolean
  /** The blueprints' totals, as the overview counts them. */
  totals: AdminUsageOverview['blueprints']
}

/**
 * What blueprints saved in the last `days` days, at a glance: the estimate, the copies made and
 * what each saved, and what the estimate is. Then the blueprints gadgets were made from, most made first, as the server
 * orders them: how many copies were made, against the window before where that was recorded all
 * through, by how many people, what building the blueprint cost and what adapting a copy did, the
 * spend that saved, and how many were made over the window, on one scale for every row. On a
 * narrow list the columns that do not fit are left out.
 */
export const UsageBlueprints = ({ days, reloads, from, compare, totals }: UsageBlueprintsProps) => {
  const { value: blueprints, busy, failed, reload } = useUsageRead(JSON.stringify([days, reloads]), (admin) => admin.getUsageBlueprints({ days }))
  const ranges = binnedRanges(windowDays(from, days))
  const runs = blueprints?.map(({ byDay }) => binned(byDay)) ?? []
  const most = Math.max(0, ...runs.flat())
  const copies = totals.instantiations.value

  return (
    <section aria-label="Blueprints" className="flex flex-col gap-4">
      <Summary
        label="Blueprint savings"
        footer={<p className="text-sm text-kumo-subtle">An estimate: what building each blueprint cost, times the copies made. Built-in blueprints have no build cost, so they aren’t counted.</p>}
      >
        <Figure label={<UsageHint hint="Build cost times copies made, for blueprints whose build cost is known">Saved (est.)</UsageHint>} value={formatMoney(totals.saved)} days={days} />
        <Figure
          label={<UsageHint hint="New gadgets made from a blueprint, and blueprints applied to existing ones">Copies made</UsageHint>}
          value={formatCount(totals.instantiations.value)}
          change={compare ? totals.instantiations : undefined}
          days={days}
        />
        <Figure label={<UsageHint hint="The estimate over the copies made beside it">Saved per copy</UsageHint>} value={copies > 0 ? formatMoney(totals.saved / copies) : UNKNOWN} days={days} />
      </Summary>
      {blueprints === undefined && failed === undefined && <p role="status" className="appears-late px-5 text-base text-kumo-subtle">Loading blueprints…</p>}
      {failed !== undefined && (
        <p role="alert" className="flex flex-wrap items-center gap-3 px-5 text-base text-kumo-subtle">
          Couldn’t load blueprints: {failed}
          <Button variant="ghost" onClick={reload}>Try again</Button>
        </p>
      )}
      {blueprints !== undefined && (
        <div aria-busy={busy || undefined} className={cn('@container transition-opacity motion-reduce:transition-none', busy && 'opacity-60')}>
          <SettingsCard>
            {blueprints.length === 0
              ? <p className="py-4 text-kumo-subtle">No gadgets were made from blueprints in the last {days} days.</p>
              : (
                  <table className="w-full table-fixed border-collapse text-left">
                    <thead className="border-b border-kumo-line">
                      <tr>
                        <th scope="col" className={HEADING}>Blueprint</th>
                        <th scope="col" className={cn(HEADING, 'w-16 text-right')}>Made</th>
                        <th scope="col" className={cn(HEADING, WIDE, 'w-20 text-right')}>
                          <UsageHint hint="People who made a copy">Adopters</UsageHint>
                        </th>
                        <th scope="col" className={cn(HEADING, WIDE, 'w-22 text-right')}>
                          <UsageHint hint="Spent building it, up to when it was published">Build cost</UsageHint>
                        </th>
                        <th scope="col" className={cn(HEADING, WIDE, 'w-24 text-right')}>
                          <UsageHint hint="Spent on average adapting a copy afterwards; not taken off the saving">Adapt / copy</UsageHint>
                        </th>
                        <th scope="col" className={cn(HEADING, 'w-20 text-right')}>
                          <UsageHint hint="Build cost times copies made">Saved (est.)</UsageHint>
                        </th>
                        <th scope="col" className={cn(HEADING, WIDE, 'w-26 ps-4 text-right')}>
                          <UsageHint hint="Copies made, on one scale for every row">Last {days} days</UsageHint>
                        </th>
                      </tr>
                    </thead>
                    <tbody>
                      {blueprints.map((blueprint, index) => {
                        const change = changeOf(blueprint.instantiations)
                        return (
                          <tr key={blueprint.ref} className="border-t border-kumo-line first:border-t-0">
                            <td className="py-3 pe-3">
                              <span className="block truncate text-kumo-default">{blueprint.title}</span>
                              {/* Wrapped between its parts, never within one. */}
                              <span className="block text-sm text-kumo-subtle">
                                <span className="inline-block max-w-full truncate align-bottom">{byline(blueprint)}{blueprint.lastUsed && ' ·'}</span>
                                {blueprint.lastUsed && <> <span className="whitespace-nowrap">last made {formatDay(blueprint.lastUsed)}</span></>}
                              </span>
                            </td>
                            <td className="py-3 text-right align-top">
                              <span className="block text-kumo-default tabular-nums">{formatCount(blueprint.instantiations.value)}</span>
                              {compare && <span className="block text-sm text-kumo-subtle tabular-nums">
                                <span aria-hidden="true">{formatChange(change)}</span>
                                <span className="sr-only">{describeChange(change, days)}</span>
                              </span>}
                            </td>
                            <td className={cn(WIDE, 'py-3 text-right align-top tabular-nums')}>{formatCount(blueprint.adopters)}</td>
                            <td className={cn(WIDE, 'py-3 text-right align-top text-kumo-subtle tabular-nums')}>{formatMaybeMoney(blueprint.buildCost)}</td>
                            <td className={cn(WIDE, 'py-3 text-right align-top text-kumo-subtle tabular-nums')}>{formatMaybeMoney(blueprint.adaptCost)}</td>
                            <td className="py-3 text-right align-top text-kumo-default tabular-nums">{formatMaybeMoney(blueprint.saved)}</td>
                            <td className={cn(WIDE, 'py-3 ps-4 text-right align-middle')}>
                              <MiniBars
                                aria-label={`Copies made of ${blueprint.title}, last ${days} days`}
                                values={runs[index]!}
                                max={most}
                                labels={ranges}
                                formatValue={(value) => `${formatCount(value)} made`}
                                partialLast
                                width={80}
                              />
                            </td>
                          </tr>
                        )
                      })}
                    </tbody>
                  </table>
                )}
          </SettingsCard>
        </div>
      )}
    </section>
  )
}
