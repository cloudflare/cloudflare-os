import { useState, type ReactNode } from 'react'
import type { AdminUsageGadget, AdminUsagePerson, AdminUsagePersonDetail } from '@gadgets/workshop-shared/api'
import { cn } from '@cloudflare/kumo/utils'
import { TONE_BG, type ChartTone } from '@/components/chartTones'
import { DailyChart } from '@/components/DailyChart'
import { Cancel01Icon } from '@/components/icons'
import { ServiceLogo } from '@/components/ServiceLogo'
import { ServiceStack } from '@/components/ServiceStack'
import { Button, Dialog } from '@gadgets/ui'
import {
  formatAxisMoney, formatCount, formatDay, formatLastDay, formatLongDay, formatMaybeMoney, formatMoney, formatShare, modelName, SOURCE_NAMES, UNKNOWN, utcDay,
} from './usageFigures'
import { compatGadgets } from './usageCompat'
import { UsageGadget } from './UsageGadget'
import { ReadFailed } from './UsageList'
import { TIER_NAMES } from './UsageOverview'
import { MONEY_TONE, SOURCE_TONES } from './usagePalette'
import { useServices, vendorFace } from './useServices'
import { useUsageRead } from './useUsageRead'

// The most of someone's gadgets read for the panel; more are counted after them.
const GADGETS_READ = 50
// Those shown until all are asked for.
const GADGETS_SHOWN = 5

const plural = (count: number, one: string, many: string) => `${formatCount(count)} ${count === 1 ? one : many}`

// One of the panel's parts: its heading, with how many where that helps, over what it lists.
const Part = ({ title, count, children }: { title: string; count?: number; children: ReactNode }) => (
  <section aria-label={title} className="flex flex-col gap-2">
    <h3 className="text-sm font-medium text-kumo-default">
      {title}
      {count !== undefined && <span className="font-normal text-kumo-subtle tabular-nums"> · {formatCount(count)}</span>}
    </h3>
    {children}
  </section>
)

// A row of a part, a bar under it as long as its share of the largest, where it has one.
const Row = ({ start, end, sub, part, whole, tone }: { start: ReactNode; end?: ReactNode; sub?: ReactNode; part?: number; whole?: number; tone?: ChartTone }) => (
  <li className="border-t border-kumo-line py-2 first:border-t-0">
    <span className="flex items-baseline justify-between gap-4">
      <span className="min-w-0 truncate text-kumo-default">{start}</span>
      {end !== undefined && <span className="shrink-0 text-sm text-kumo-subtle tabular-nums">{end}</span>}
    </span>
    {part !== undefined && whole !== undefined && tone && (
      <span aria-hidden="true" className="mt-1 block h-1 overflow-hidden rounded-full bg-kumo-contrast/6">
        <span className={cn('block h-full rounded-full', TONE_BG[tone])} style={{ width: `${whole > 0 ? Math.max(part > 0 ? 2 : 0, (part / whole) * 100) : 0}%` }} />
      </span>
    )}
    {sub && <span className="mt-0.5 block truncate text-sm text-kumo-subtle">{sub}</span>}
  </li>
)

const Quiet = ({ children }: { children: ReactNode }) => <p className="text-sm text-kumo-subtle">{children}</p>

// What one person's read says: spend and activity by day, spend by source and by model, the
// gatekeepers called for them, and the workspaces they spent in.
const Detail = ({ detail }: { detail: AdminUsagePersonDetail }) => {
  const services = useServices()
  const total = detail.person.spend
  const topSource = Math.max(0, ...detail.spendBySource.map(({ cost }) => cost))
  const topModel = Math.max(0, ...detail.spendByModel.map(({ cost }) => cost))
  const topWorkspace = Math.max(0, ...detail.workspaces.map(({ cost }) => cost))
  const activeDays = detail.byDay.filter(({ active }) => active).length
  return (
    <>
      <Part title="Spend by day">
        <DailyChart
          aria-label="Their spend by day"
          kind="bar"
          days={detail.byDay.map(({ day }) => formatDay(day))}
          dayNames={detail.byDay.map(({ day, active }) => `${formatLongDay(day)}${active ? '' : ', not active'}`)}
          series={[{ label: 'Spend', values: detail.byDay.map(({ spend }) => spend), tone: MONEY_TONE }]}
          formatValue={formatMoney}
          formatTick={formatAxisMoney}
          partialLast
          height={120}
        />
        <Quiet>Active on {plural(activeDays, 'day', 'days')} of {detail.days}.</Quiet>
      </Part>
      <div className="grid gap-6 sm:grid-cols-2">
        <Part title="By source">
          {topSource === 0
            ? <Quiet>{total === 0 ? 'No spend in this time.' : 'Not split by source for this time.'}</Quiet>
            : (
                <ul className="flex flex-col">
                  {detail.spendBySource.filter(({ cost }) => cost > 0).map(({ purpose, cost }) => (
                    <Row key={purpose} start={SOURCE_NAMES[purpose]} end={`${formatShare(cost, total)} · ${formatMoney(cost)}`} part={cost} whole={topSource} tone={SOURCE_TONES[purpose]} />
                  ))}
                </ul>
              )}
        </Part>
        <Part title="By model">
          {detail.spendByModel.length === 0
            ? <Quiet>No spend in this time.</Quiet>
            : (
                <ul className="flex flex-col">
                  {detail.spendByModel.map(({ model, cost, calls }) => (
                    <Row key={model} start={<span title={model}>{modelName(model)}</span>} end={formatMoney(cost)} sub={plural(calls, 'call', 'calls')} part={cost} whole={topModel} tone={MONEY_TONE} />
                  ))}
                </ul>
              )}
        </Part>
      </div>
      <Part title="Gatekeepers they used" count={detail.connections.length}>
        {detail.connections.length === 0
          ? <Quiet>None in this time.</Quiet>
          : (
              <ul className="flex flex-col">
                {detail.connections.map((vendor) => {
                  const face = vendorFace(services, vendor)
                  return (
                    <li key={vendor.vendorId} className="flex items-center gap-3 border-t border-kumo-line py-2 first:border-t-0">
                      <ServiceLogo name={face.name} src={face.logoUrl} color={face.color} small />
                      <span className="min-w-0 flex-1 truncate text-kumo-default">{face.name}</span>
                      <span className="shrink-0 text-sm text-kumo-subtle tabular-nums">{plural(vendor.reads, 'read', 'reads')} · {plural(vendor.actions, 'action', 'actions')}</span>
                    </li>
                  )
                })}
              </ul>
            )}
      </Part>
      <Part title="Workspaces they spent in" count={detail.workspaces.length}>
        {detail.workspaces.length === 0
          ? <Quiet>None in this time.</Quiet>
          : (
              <ul className="flex flex-col">
                {detail.workspaces.map(({ title, owner, cost, gadgets }, place) => (
                  // Titles need not be unique, nor set, so the rows are keyed by place.
                  <Row
                    key={place}
                    start={title || 'Untitled workspace'}
                    end={formatMoney(cost)}
                    sub={[owner && owner.id !== detail.person.id ? `${owner.name}’s` : undefined, plural(gadgets, 'gadget', 'gadgets')].filter(Boolean).join(' · ')}
                    part={cost}
                    whole={topWorkspace}
                    tone={MONEY_TONE}
                  />
                ))}
              </ul>
            )}
      </Part>
    </>
  )
}

/**
 * What one person did in the last `days` days: their figures; spend and activity by day, spend by
 * source and by model, the gatekeepers called for them and the workspaces they spent in, from the
 * read of one person; then the gadgets they own, most used by others first, five until all are
 * asked for, each opening as itself; and their blueprints copied in that time.
 */
const PersonDetail = ({ person, days, onGadget }: { person: AdminUsagePerson; days: number; onGadget: (gadget: AdminUsageGadget) => void }) => {
  const services = useServices()
  const [all, setAll] = useState(false)
  const { value: detail, failed: detailFailed, reload: reloadDetail } = useUsageRead(JSON.stringify(['person', person.id, days]), (admin) =>
    admin.getUsagePerson(person.id, { days }))
  // Owners are searched by id among titles and names too, so only theirs are kept.
  const { value: gadgets, failed: gadgetsFailed, reload: reloadGadgets } = useUsageRead(JSON.stringify(['gadgets', person.id, days]), (admin) =>
    admin.getUsageGadgets({ days, query: person.id, sort: 'usersBesidesOwner', limit: GADGETS_READ }).then(compatGadgets))
  const { value: blueprints, failed: blueprintsFailed, reload: reloadBlueprints } = useUsageRead(JSON.stringify(['blueprints', days]), (admin) =>
    admin.getUsageBlueprints({ days }))
  const theirs = gadgets?.gadgets
    .filter(({ owner }) => owner?.id === person.id)
    .toSorted((a, b) => b.usersBesidesOwner - a.usersBesidesOwner || b.opens - a.opens || a.title.localeCompare(b.title))
  const published = blueprints?.filter(({ author }) => author?.id === person.id)

  const figures: [string, string][] = [
    ['Spend', formatMoney(person.spend)],
    ['Agent turns', formatCount(person.turns)],
    ['Workspaces', formatCount(person.workspaces)],
    ['Top model', person.topModel ? modelName(person.topModel) : UNKNOWN],
    ['Built in this time', formatCount(person.gadgetsBuilt)],
    ['Gadgets used', formatCount(person.gadgetsUsed)],
    ['People reached', formatCount(person.peopleReached)],
    ['Blueprint copies', formatCount(person.blueprintCopies)],
  ]

  return (
    <div className="flex min-h-0 flex-1 flex-col gap-6 overflow-y-auto px-6 pb-6">
      <dl className="grid grid-cols-2 gap-x-6 gap-y-3 sm:grid-cols-4">
        {figures.map(([label, value]) => (
          <div key={label} className="flex min-w-0 flex-col">
            <dt className="text-sm text-kumo-subtle">{label}</dt>
            <dd className="truncate text-kumo-default tabular-nums">{value}</dd>
          </div>
        ))}
      </dl>
      {detailFailed !== undefined
        ? <ReadFailed what="their activity" onRetry={reloadDetail} />
        : detail === undefined
          ? <p role="status" className="appears-late text-sm text-kumo-subtle">Loading…</p>
          : <Detail detail={detail} />}
      <Part title="Their gadgets" count={theirs?.length}>
        {gadgetsFailed !== undefined
          ? <ReadFailed what="their gadgets" onRetry={reloadGadgets} />
          : theirs === undefined
            ? <p role="status" className="appears-late text-sm text-kumo-subtle">Loading…</p>
            : theirs.length === 0
              ? <Quiet>None.</Quiet>
              : (
                  <>
                    <ul className="flex flex-col">
                      {(all ? theirs : theirs.slice(0, GADGETS_SHOWN)).map((gadget) => (
                        <li key={gadget.ref} className="flex items-center gap-3 border-t border-kumo-line first:border-t-0">
                          <button type="button" onClick={() => onGadget(gadget)} className="flex min-w-0 flex-1 cursor-pointer flex-col rounded-sm py-2 text-left focus-visible:outline-offset-2 [&:hover>span:first-child]:underline">
                            <span className="truncate text-kumo-default">{gadget.title || 'Untitled'}</span>
                            <span className="text-sm text-kumo-subtle tabular-nums">
                              {plural(gadget.usersBesidesOwner, 'other using', 'others using')} · {plural(gadget.opens, 'open', 'opens')}
                            </span>
                          </button>
                          {gadget.services.length > 0 && <ServiceStack label="Called" services={gadget.services.map((vendor) => vendorFace(services, vendor))} />}
                        </li>
                      ))}
                    </ul>
                    {theirs.length > GADGETS_SHOWN && (
                      <Button variant="ghost" onClick={() => setAll((shown) => !shown)} className="self-start">
                        {all ? 'Show fewer' : `Show all ${formatCount(theirs.length)}`}
                      </Button>
                    )}
                    {all && gadgets!.next !== undefined && <Quiet>The {GADGETS_READ} most used by others are shown.</Quiet>}
                  </>
                )}
      </Part>
      <Part title="Their blueprints copied in this time" count={published?.length}>
        {blueprintsFailed !== undefined
          ? <ReadFailed what="their blueprints" onRetry={reloadBlueprints} />
          : published === undefined
            ? <p role="status" className="appears-late text-sm text-kumo-subtle">Loading…</p>
            : published.length === 0
              ? <Quiet>None.</Quiet>
              : (
                  <ul className="flex flex-col">
                    {published.map((blueprint) => (
                      <Row key={blueprint.ref} start={blueprint.title} end={`${plural(blueprint.instantiations.value, 'copy', 'copies')} · saved ${formatMaybeMoney(blueprint.saved)}`} />
                    ))}
                  </ul>
                )}
      </Part>
    </div>
  )
}

export type UsagePersonProps = {
  /** Who is shown, or none, when it is closed. */
  person?: AdminUsagePerson
  days: number
  onClose: () => void
}

/** One person's use of the deployment in the last `days` days, over the People list; a gadget of theirs opens over it. */
export const UsagePerson = ({ person, days, onClose }: UsagePersonProps) => {
  const [gadget, setGadget] = useState<AdminUsageGadget>()
  const today = utcDay(Date.now())
  return (
    <>
      <Dialog open={person !== undefined} onOpenChange={(open) => { if (!open) onClose() }} wide>
        {person && (
          <>
            <header className="flex items-start gap-3 p-6 pb-4">
              <div className="flex min-w-0 flex-1 flex-col gap-1 leading-snug">
                <Dialog.Title className="flex min-w-0 items-center gap-2 text-lg font-medium text-kumo-default">
                  <span className="truncate">{person.name}</span>
                  {person.isAdmin && <span className="shrink-0 rounded-md bg-kumo-contrast/6 px-1.5 text-xs font-normal text-kumo-subtle">Admin</span>}
                </Dialog.Title>
                <Dialog.Description className="text-sm text-kumo-subtle">
                  {[
                    person.id !== person.name && person.id,
                    person.lastActive ? `Last active ${formatLastDay(person.lastActive, today).replace(/^(Today|Yesterday)$/, (word: string) => word.toLowerCase())}` : 'Never active',
                    TIER_NAMES[person.tier],
                    `${plural(person.activeDays, 'day', 'days')} active in the last ${days}`,
                  ].filter(Boolean).join(' · ')}
                </Dialog.Description>
              </div>
              <Button variant="ghost" icon={<Cancel01Icon weight="bold" />} aria-label="Close" onClick={onClose} className="text-kumo-subtle hover:text-kumo-default focus-visible:text-kumo-default" />
            </header>
            <PersonDetail person={person} days={days} onGadget={setGadget} />
          </>
        )}
      </Dialog>
      <UsageGadget gadget={gadget} days={days} onClose={() => setGadget(undefined)} />
    </>
  )
}
