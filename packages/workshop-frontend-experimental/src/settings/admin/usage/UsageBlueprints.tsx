import type { AdminUsageBlueprint } from '@gadgets/workshop-shared/api'
import { cn } from '@cloudflare/kumo/utils'
import { Button, SettingsCard } from '@gadgets/ui'
import { MiniBars } from '@/components/MiniBars'
import { binned, binnedRanges, changeOf, describeChange, formatChange, formatCount, formatDay, formatMaybeMoney, UNKNOWN, windowDays } from './usageFigures'
import { UsageHint } from './UsageHint'
import type { UsageRead } from './useUsageRead'

// Shown in a column only where the list is wide enough for it.
const WIDE = 'hidden @xl:table-cell'
const HEADING = 'py-3 align-bottom text-sm font-normal text-kumo-subtle'

// Who a blueprint is by, as its row says it.
const byline = ({ author, bundled }: AdminUsageBlueprint) => (author ? author.name : bundled ? 'Built in' : UNKNOWN)

export type UsageBlueprintsProps = {
  /** The blueprints, as read for the window. */
  read: UsageRead<AdminUsageBlueprint[]>
  days: number
  /** The window's first day (YYYY-MM-DD). */
  from: string
  /** The window before was recorded all through, so that changes from it mean something. */
  compare: boolean
}

/**
 * The blueprints gadgets were made from in the last `days` days, most made first, as the server
 * orders them: how many copies were made, against the window before where that was recorded all
 * through, by how many people, what building the blueprint cost and what adapting a copy did, the
 * spend that saved, and how many were made over the window, on one scale for every row. On a
 * narrow list the columns that do not fit are left out.
 */
export const UsageBlueprints = ({ read: { value: blueprints, busy, failed, reload }, days, from, compare }: UsageBlueprintsProps) => {
  const ranges = binnedRanges(windowDays(from, days))
  const runs = blueprints?.map(({ byDay }) => binned(byDay)) ?? []
  const most = Math.max(0, ...runs.flat())

  return (
    <section aria-label="Blueprints" className="flex flex-col gap-4">
      <p className="px-5 text-sm text-kumo-subtle">Saved is an estimate: what building each cost, less what adapting each copy cost.</p>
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
                        <th scope="col" className={cn(HEADING, WIDE, 'w-20 text-right')}>
                          <UsageHint hint="Spent building it, up to when it was published">Build cost</UsageHint>
                        </th>
                        <th scope="col" className={cn(HEADING, WIDE, 'w-20 text-right')}>
                          <UsageHint hint="Spent on average adapting a copy afterwards">Adapt / copy</UsageHint>
                        </th>
                        <th scope="col" className={cn(HEADING, 'w-20 text-right')}>
                          <UsageHint hint="Build cost less adapting, for each copy">Saved (est.)</UsageHint>
                        </th>
                        <th scope="col" className={cn(HEADING, WIDE, 'w-30 ps-5 text-right')}>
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
                              <span className="flex flex-wrap gap-x-1 text-sm text-kumo-subtle">
                                <span className="max-w-full truncate">{byline(blueprint)}</span>
                                {blueprint.lastUsed && <span className="whitespace-nowrap">· last made {formatDay(blueprint.lastUsed)}</span>}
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
                            <td className={cn(WIDE, 'py-3 ps-5 text-right align-middle')}>
                              <MiniBars
                                aria-label={`Copies made of ${blueprint.title}, last ${days} days`}
                                values={runs[index]!}
                                max={most}
                                labels={ranges}
                                formatValue={(value) => `${formatCount(value)} made`}
                                partialLast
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
