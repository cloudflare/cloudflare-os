import type { AdminUsageBlueprintDetail } from '@gadgets/workshop-shared/api'
import { DailyChart } from '@/components/DailyChart'
import { formatCompactCount, formatCount, formatDay, formatLastDay, formatLongDay, formatMoney, utcDay, windowDays, USAGE_SO_FAR } from './usageFigures'
import { DialogHeader, Figures, Loading, Part, Quiet, Row } from './UsageDialog'
import { workspaceLine } from './UsageGadget'
import { Dash, UsageHint } from './UsageHint'
import { ChangeNote } from './UsageSummary'
import { ReadFailed } from './UsageList'
import { BUILT_TONE } from './usagePalette'
import { useShowUsage, type UsageItem } from './usageShow'
import { useUsageRead } from './useUsageRead'

const plural = (count: number, one: string, many: string) => `${formatCount(count)} ${count === 1 ? one : many}`

/** How a blueprint was used, as a copy's row says it. */
const COPY_KINDS: Record<AdminUsageBlueprintDetail['copies'][number]['kind'], string> = {
  workspace: 'New workspace',
  added: 'Added by an agent',
  applied: 'Applied to a gadget',
}

/** Why a blueprint has no build cost, and so no saving, as every view says it. */
export const noCost = (bundled: boolean) => (bundled ? 'Built-in blueprints have no build cost, so they aren’t counted' : 'Published before usage was recorded, so its build cost isn’t known')

// What the read of it says: its figures, copies by day, who copied it, and each copy, newest first.
const Detail = ({ detail, compare }: { detail: AdminUsageBlueprintDetail; compare: boolean }) => {
  const show = useShowUsage()
  const today = utcDay(Date.now())
  const { blueprint, adopters, copies } = detail
  const days = windowDays(detail.from, detail.days)
  const mostCopies = Math.max(0, ...adopters.map(({ copies: count }) => count))
  return (
    <>
      <Figures
        lead={[
          ['Copies made', formatCount(blueprint.instantiations.value), compare && <ChangeNote count={blueprint.instantiations} days={detail.days} />],
          [<UsageHint key="adopters" hint="People who made a copy">Adopters</UsageHint>, formatCount(blueprint.adopters)],
          [<UsageHint key="build" hint="Spent building it, up to when it was published">Build cost</UsageHint>, blueprint.buildCost === undefined ? <Dash why={noCost(blueprint.bundled)} /> : formatMoney(blueprint.buildCost)],
          [<UsageHint key="saved" hint="Build cost times copies made by people besides its author, whose own copies save nothing">Saved (est.)</UsageHint>, blueprint.saved === undefined ? <Dash why={noCost(blueprint.bundled)} /> : formatMoney(blueprint.saved)],
        ]}
        rest={blueprint.authorCopies > 0 ? [[<UsageHint key="own" hint="Copies its author made of it, which save nothing">Of the copies</UsageHint>, `${formatCount(blueprint.authorCopies)} by its author`]] : []}
      />
      <Part title="Copies by day">
        <DailyChart
          aria-label="Copies made of it by day"
          kind="bar"
          days={days.map(formatDay)}
          dayNames={days.map(formatLongDay)}
          series={[{ label: 'Copies', values: detail.byDay, tone: BUILT_TONE }]}
          formatValue={formatCount}
          formatTick={formatCompactCount}
          integer
          partialLast={USAGE_SO_FAR}
          height={132}
        />
      </Part>
      <Part title="Who copied it" count={adopters.length}>
        {adopters.length === 0
          ? <Quiet>No one in this time.</Quiet>
          : (
              <ul className="flex flex-col">
                {adopters.map(({ person, copies: count, lastCopied }) => (
                  <Row
                    key={person.id}
                    start={person.name}
                    end={`${plural(count, 'copy', 'copies')} · last ${formatLastDay(lastCopied, today).replace(/^(Today|Yesterday)$/, (word: string) => word.toLowerCase())}`}
                    part={count}
                    whole={mostCopies}
                    tone={BUILT_TONE}
                    onPress={() => show({ kind: 'person', person })}
                  />
                ))}
              </ul>
            )}
      </Part>
      <Part title="Copies, newest first" count={copies.length}>
        {copies.length === 0
          ? <Quiet>None in this time.</Quiet>
          : (
              <ul className="flex flex-col">
                {copies.map((copy, place) => (
                  // The same person may use it the same way twice a day, in two workspaces, so the rows are keyed by place.
                  <Row
                    key={place}
                    start={`${formatLastDay(copy.day, today)} · ${copy.person.name}`}
                    end={copy.count > 1 ? `${COPY_KINDS[copy.kind]} ×${formatCount(copy.count)}` : COPY_KINDS[copy.kind]}
                    sub={[workspaceLine(copy), copy.owner && copy.owner.id !== copy.person.id && `${copy.owner.name}’s`].filter(Boolean).join(' · ') || undefined}
                    onPress={() => show({ kind: 'person', person: copy.person })}
                  />
                ))}
              </ul>
            )}
      </Part>
    </>
  )
}

export type BlueprintDialogProps = {
  item: Extract<UsageItem, { kind: 'blueprint' }>
  days: number
  /** The window before was recorded all through, so a change from it means something. */
  compare: boolean
  onBack?: () => void
  onClose: () => void
}

/**
 * One blueprint's use in the last `days` days: who published it; how many copies were made, by
 * how many people, what it cost to build and what that saved; copies by day; who copied it; and
 * each copy, how it was used and where. Whoever they were is shown on choosing them.
 */
export const BlueprintDialog = ({ item, days, compare, onBack, onClose }: BlueprintDialogProps) => {
  const show = useShowUsage()
  const { value: detail, failed, reload } = useUsageRead(JSON.stringify(['blueprint', item.ref, days]), (admin) => admin.getUsageBlueprint(item.ref, { days }))
  const blueprint = detail?.blueprint ?? item.row
  const author = blueprint?.author
  return (
    <>
      <DialogHeader
        title={<span className="truncate">{item.title || 'Untitled'}</span>}
        parts={[
          `Last ${days} days`,
          author
            ? <button type="button" onClick={() => show({ kind: 'person', person: author })} className="cursor-pointer rounded-sm underline decoration-current/40 underline-offset-4 hover:text-kumo-default">{author.name}</button>
            : blueprint?.bundled ? 'Built-in' : undefined,
          blueprint?.lastUsed && `last made ${formatLastDay(blueprint.lastUsed, utcDay(Date.now())).replace(/^(Today|Yesterday)$/, (word: string) => word.toLowerCase())}`,
        ].filter(Boolean)}
        onBack={onBack}
        onClose={onClose}
      />
      <div className="flex min-h-0 flex-1 flex-col gap-6 overflow-y-auto px-6 pb-6">
        {failed !== undefined
          ? <ReadFailed what="its copies" onRetry={reload} />
          : detail === undefined ? <Loading /> : <Detail detail={detail} compare={compare} />}
      </div>
    </>
  )
}
