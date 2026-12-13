import type { AdminUsageBlueprint, AdminUsageOverview } from '@gadgets/workshop-shared/api'
import { cn } from '@cloudflare/kumo/utils'
import { SettingsCard } from '@gadgets/ui'
import { MiniBars } from '@/components/MiniBars'
import { binned, binnedRanges, formatCount, formatDay, formatMoney, UNKNOWN, windowDays } from './usageFigures'
import { Dash, UsageHint } from './UsageHint'
import { ReadFailed } from './UsageList'
import { ChangeNote, Figure, Summary } from './UsageSummary'
import { noCost } from './UsageBlueprint'
import { useShowUsage } from './usageShow'
import { useUsageRead } from './useUsageRead'

// Shown in a column only where the list is wide enough for it, and those that matter less only
// where it is wider still, so that the blueprint's name keeps the room.
const WIDE = 'hidden @xl:table-cell'
const WIDER = 'hidden @3xl:table-cell'
const HEADING = 'py-3 align-bottom text-sm font-normal text-kumo-subtle'

// A sum of money, or a dash that says why there is none.
const Money = ({ value, why }: { value?: number; why: string }) => (value === undefined ? <Dash why={why} /> : formatMoney(value))

// Who a blueprint is by, as its row says it.
const byline = ({ author, bundled }: AdminUsageBlueprint) => (author ? author.name : bundled ? 'Built-in' : UNKNOWN)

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
 * What blueprints saved in the last `days` days, at a glance: the estimate, the copies made, those
 * of blueprints whose build cost is known, which alone the estimate counts, and what each of those
 * saved, so that the figures divide; and what the estimate is. Then the blueprints gadgets were
 * made from, most made first, as the server orders them: how many copies were made, against the
 * window before where that was recorded all through, by how many people, what building the
 * blueprint cost and what adapting a copy did, the spend that saved (a built-in one's is not
 * counted), and how many were made over the window, on one scale for every row. On a narrow list
 * the columns that do not fit are left out.
 */
export const UsageBlueprints = ({ days, reloads, from, compare, totals }: UsageBlueprintsProps) => {
  const show = useShowUsage()
  const { value: blueprints, busy, failed, reload } = useUsageRead(JSON.stringify([days, reloads]), (admin) => admin.getUsageBlueprints({ days }))
  const ranges = binnedRanges(windowDays(from, days))
  const runs = blueprints?.map(({ byDay }) => binned(byDay)) ?? []
  const most = Math.max(0, ...runs.flat())
  // Copies others made of blueprints with a known build cost, which alone the estimate counts, and what they saved.
  const counted = blueprints?.filter(({ buildCost }) => buildCost !== undefined)
  const countedCopies = counted?.reduce((sum, { instantiations, authorCopies }) => sum + instantiations.value - authorCopies, 0)
  const countedSaved = counted?.reduce((sum, { saved }) => sum + (saved ?? 0), 0) ?? 0

  return (
    <section aria-label="Blueprints" className="flex flex-col gap-4">
      <Summary
        label="Blueprint savings"
        columns={4}
        footer={<p className="text-sm text-kumo-subtle">An estimate: what building each blueprint cost, times the copies made, before adapting them.</p>}
      >
        <Figure label={<UsageHint hint="Build cost times copies made by people besides its author, whose own copies save nothing, for blueprints whose build cost is known">Saved (est.)</UsageHint>} value={formatMoney(totals.saved)} days={days} />
        <Figure
          label={<UsageHint hint="New gadgets made from a blueprint, and blueprints applied to existing ones">Copies made</UsageHint>}
          value={formatCount(totals.instantiations.value)}
          change={compare ? totals.instantiations : undefined}
          days={days}
        />
        <Figure
          label="Copies counted"
          value={countedCopies === undefined ? UNKNOWN : formatCount(countedCopies)}
          days={days}
        >
          {/* Why it is fewer than those made, said where the two are side by side. */}
          Of those made, copies of blueprints with a build cost, their authors’ own left out
        </Figure>
        <Figure label="Saved per counted copy" value={countedCopies ? formatMoney(countedSaved / countedCopies) : UNKNOWN} days={days} />
      </Summary>
      {blueprints === undefined && failed === undefined && <p role="status" className="appears-late px-5 text-base text-kumo-subtle">Loading blueprints…</p>}
      {failed !== undefined && <ReadFailed what="blueprints" onRetry={reload} />}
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
                        <th scope="col" className={cn(HEADING, 'w-16 text-right', compare && '@xl:w-28')}>Made</th>
                        <th scope="col" className={cn(HEADING, WIDER, 'w-22 text-right')}>
                          <UsageHint hint="People who made a copy">Adopters</UsageHint>
                        </th>
                        <th scope="col" className={cn(HEADING, WIDE, 'w-22 text-right')}>
                          <UsageHint hint="Spent building it, up to when it was published">Build cost</UsageHint>
                        </th>
                        <th scope="col" className={cn(HEADING, WIDER, 'w-24 text-right')}>
                          <UsageHint hint="Spent on average adapting a copy afterwards; not taken off the saving">Adapt cost</UsageHint>
                        </th>
                        <th scope="col" className={cn(HEADING, 'w-24 text-right')}>
                          <UsageHint hint="Build cost times copies made by people besides its author, whose own copies save nothing">Saved (est.)</UsageHint>
                        </th>
                        <th scope="col" className={cn(HEADING, WIDE, 'w-26 ps-4 text-right')}>
                          <UsageHint hint="Copies made, on one scale for every row">Last {days} days</UsageHint>
                        </th>
                      </tr>
                    </thead>
                    <tbody>
                      {blueprints.map((blueprint, index) => {
                        // Who it is by and when it was last made, on one line that is cut short rather than wrapped, so every row is as tall.
                        const sub = [byline(blueprint), blueprint.lastUsed && `Last made ${formatDay(blueprint.lastUsed)}`].filter(Boolean).join(' · ')
                        const open = () => show({ kind: 'blueprint', ref: blueprint.ref, title: blueprint.title, row: blueprint })
                        return (
                          // The whole row shows the blueprint to a pointer; its title is the button for the keyboard.
                          <tr key={blueprint.ref} onClick={open} className="cursor-pointer border-t border-kumo-line first:border-t-0">
                            <td className="py-3 pe-3">
                              <button
                                type="button"
                                title={blueprint.title}
                                onClick={(event) => {
                                  event.stopPropagation()
                                  open()
                                }}
                                className="block max-w-full cursor-pointer truncate rounded-sm text-left text-kumo-default hover:underline focus-visible:outline-offset-2"
                              >
                                {blueprint.title}
                              </button>
                              <span title={sub} className="block truncate text-sm text-kumo-subtle">{sub}</span>
                            </td>
                            <td className="py-3 text-right align-top">
                              {/* How it moved before the figure, on its line, as on every row; where the
                                  card is narrow, the title has the room instead. */}
                              <span className="inline-flex items-baseline justify-end gap-2 tabular-nums">
                                {compare && <ChangeNote count={blueprint.instantiations} days={days} className="hidden @xl:inline-flex" />}
                                <span className="text-kumo-default">{formatCount(blueprint.instantiations.value)}</span>
                              </span>
                            </td>
                            <td className={cn(WIDER, 'py-3 text-right align-top tabular-nums')}>{formatCount(blueprint.adopters)}</td>
                            <td className={cn(WIDE, 'py-3 text-right align-top text-kumo-subtle tabular-nums')}><Money value={blueprint.buildCost} why={noCost(blueprint.bundled)} /></td>
                            <td className={cn(WIDER, 'py-3 text-right align-top text-kumo-subtle tabular-nums')}><Money value={blueprint.adaptCost} why="Not known yet" /></td>
                            {/* With no build cost, its copies save nothing the estimate counts. */}
                            <td className="py-3 text-right align-top text-kumo-default tabular-nums"><Money value={blueprint.saved} why={noCost(blueprint.bundled)} /></td>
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
