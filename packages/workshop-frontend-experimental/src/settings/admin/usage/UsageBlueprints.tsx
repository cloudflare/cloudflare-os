import type { AdminUsageBlueprint } from '@gadgets/workshop-shared/api'
import { cn } from '@cloudflare/kumo/utils'
import { Button, SettingsCard, SettingsGroup } from '@gadgets/ui'
import { Sparkline } from '@/components/Sparkline'
import { binned, changeOf, describeChange, formatChange, formatCount, formatDay, formatMaybeMoney, UNKNOWN } from './usageFigures'
import { useUsageRead } from './useUsageRead'

// Shown in a column only where the list is wide enough for it.
const WIDE = 'hidden @xl:table-cell'
const HEADING = 'py-3 text-sm font-normal whitespace-nowrap text-kumo-subtle'

// Who a blueprint is by, as its row says it.
const byline = ({ author, bundled }: AdminUsageBlueprint) => (author ? author.name : bundled ? 'Built in' : UNKNOWN)

/**
 * The blueprints gadgets were made from in the last `days` days, most made first, as the server
 * orders them: how many were made, against the window before where that was recorded all through (`compare`), by how many people, what making
 * the blueprint cost and what adapting a copy did, the spend that saved, when one was last made,
 * and how many on each day. On a narrow list the columns that do not fit are left out.
 */
export const UsageBlueprints = ({ days, reloads, compare }: { days: number; reloads: number; compare: boolean }) => {
  const { value: blueprints, busy, failed, reload } = useUsageRead(JSON.stringify([days, reloads]), (admin) => admin.getUsageBlueprints({ days }))

  return (
    <SettingsGroup
      title="Blueprints"
      description="Saved is an estimate: what building each cost, less what adapting each copy cost."
      plain
    >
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
                        <th scope="col" className={cn(HEADING, WIDE, 'w-20 text-right')}>Adopters</th>
                        <th scope="col" className={cn(HEADING, WIDE, 'w-18 text-right')}>Build</th>
                        <th scope="col" className={cn(HEADING, WIDE, 'w-18 text-right')}>Adapt</th>
                        <th scope="col" className={cn(HEADING, 'w-20 text-right')}>Saved</th>
                        <th scope="col" className={cn(HEADING, WIDE, 'w-20 ps-5')}><span className="sr-only">Made by day</span></th>
                      </tr>
                    </thead>
                    <tbody>
                      {blueprints.map((blueprint) => {
                        const change = changeOf(blueprint.instantiations)
                        return (
                          <tr key={blueprint.ref} className="border-t border-kumo-line first:border-t-0">
                            <td className="py-3 pe-3">
                              <span className="block truncate text-kumo-default">{blueprint.title}</span>
                              <span className="block truncate text-sm text-kumo-subtle">
                                {byline(blueprint)}
                                {blueprint.lastUsed && <> · last made {formatDay(blueprint.lastUsed)}</>}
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
                            <td className={cn(WIDE, 'py-3 ps-5 align-middle')}>
                              <Sparkline values={binned(blueprint.byDay)} width={56} />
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
    </SettingsGroup>
  )
}
