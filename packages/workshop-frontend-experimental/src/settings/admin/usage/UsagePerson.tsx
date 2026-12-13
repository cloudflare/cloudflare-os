import { useState } from 'react'
import type { AdminUsageGadget, AdminUsagePerson, AdminUsagePersonDetail, NamedUser } from '@gadgets/workshop-shared/api'
import { DailyChart } from '@/components/DailyChart'
import { ServiceStack } from '@/components/ServiceStack'
import { Button, Dialog } from '@gadgets/ui'
import {
  formatAxisMoney, formatCount, formatDay, formatLastDay, formatLongDay, formatMoney, formatShare, modelName, SOURCE_NAMES, utcDay,
} from './usageFigures'
import { DialogHeader, Figures, NameTag, Part, Quiet, Row, VendorRow } from './UsageDialog'
import { UsageGadget, workspaceLine } from './UsageGadget'
import { Dash } from './UsageHint'
import { ReadFailed } from './UsageList'
import { TIER_NAMES } from './UsageOverview'
import { MONEY_TONE, SOURCE_TONES } from './usagePalette'
import { useServices, vendorFace } from './useServices'
import { useUsageRead } from './useUsageRead'

// The most of someone's gadgets read for the dialog; more are counted after them.
const GADGETS_READ = 50
// Those shown until all are asked for.
const GADGETS_SHOWN = 5

const plural = (count: number, one: string, many: string) => `${formatCount(count)} ${count === 1 ? one : many}`

// What one person's read says: spend by day, spend by source and by model, the gatekeepers called
// for them, and the workspaces they spent in.
const Detail = ({ detail }: { detail: AdminUsagePersonDetail }) => {
  const services = useServices()
  const total = detail.person.spend
  const topSource = Math.max(0, ...detail.spendBySource.map(({ cost }) => cost))
  const topModel = Math.max(0, ...detail.spendByModel.map(({ cost }) => cost))
  const topWorkspace = Math.max(0, ...detail.workspaces.map(({ cost }) => cost))
  return (
    <>
      <Part title="Spend by day">
        <DailyChart
          aria-label="Their spend by day"
          kind="bar"
          days={detail.byDay.map(({ day }) => formatDay(day))}
          dayNames={detail.byDay.map(({ day, active }) => `${formatLongDay(day)}${active ? '' : ', not active'}`)}
          series={[{ label: 'Spend', values: detail.byDay.map(({ spend }) => spend), tone: 'strong' }]}
          formatValue={formatMoney}
          formatTick={formatAxisMoney}
          partialLast
          height={132}
        />
      </Part>
      <div className="grid gap-6 sm:grid-cols-2">
        <Part title="By source">
          {topSource === 0
            ? <Quiet>No spend in this time.</Quiet>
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
                {detail.connections.map((vendor) => (
                  <VendorRow key={vendor.vendorId} face={vendorFace(services, vendor)} end={`${plural(vendor.reads, 'read', 'reads')} · ${plural(vendor.actions, 'action', 'actions')}`} />
                ))}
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

// Their figures over the window: what they spent, on how many days they came, how many people their
// gadgets reached and how many they built, large; the rest quieter.
const PersonFigures = ({ person, days }: { person: AdminUsagePerson; days: number }) => (
  <Figures
    lead={[
      ['Spend', formatMoney(person.spend)],
      ['Active days', <>{formatCount(person.activeDays)}<span className="text-base font-normal text-kumo-subtle"> of {days}</span></>],
      ['People reached', formatCount(person.peopleReached)],
      ['Gadgets built', formatCount(person.gadgetsBuilt)],
    ]}
    rest={[
      ['Agent turns', formatCount(person.turns)],
      ['Gadgets used', formatCount(person.gadgetsUsed)],
      ['Workspaces', formatCount(person.workspaces)],
      ['Blueprint copies', formatCount(person.blueprintCopies)],
      ['Top model', person.topModel ? modelName(person.topModel) : <Dash why="No model spend in this time" />],
    ]}
  />
)

/**
 * What one person did in the last `days` days: their figures and, from the read of one person,
 * spend by day, by source and by model, the gatekeepers called for them and the workspaces they
 * spent in; then the gadgets they own, most used by others first, five until all are asked for,
 * each opening as itself; and their blueprints copied in that time. Their figures come with the
 * read where a list did not have them already.
 */
const PersonDetail = ({ person, days, onGadget }: { person: NamedUser | AdminUsagePerson; days: number; onGadget: (gadget: AdminUsageGadget) => void }) => {
  const services = useServices()
  const [all, setAll] = useState(false)
  const { value: detail, failed: detailFailed, reload: reloadDetail } = useUsageRead(JSON.stringify(['person', person.id, days]), (admin) =>
    admin.getUsagePerson(person.id, { days }))
  // Owners are searched by id among titles and names too, so only theirs are kept.
  const { value: gadgets, failed: gadgetsFailed, reload: reloadGadgets } = useUsageRead(JSON.stringify(['gadgets', person.id, days]), (admin) =>
    admin.getUsageGadgets({ days, query: person.id, sort: 'usersBesidesOwner', limit: GADGETS_READ }))
  const { value: blueprints, failed: blueprintsFailed, reload: reloadBlueprints } = useUsageRead(JSON.stringify(['blueprints', days]), (admin) =>
    admin.getUsageBlueprints({ days }))
  const theirs = gadgets?.gadgets
    .filter(({ owner }) => owner?.id === person.id)
    .toSorted((a, b) => b.usersBesidesOwner - a.usersBesidesOwner || b.opens - a.opens || a.title.localeCompare(b.title))
  const published = blueprints?.filter(({ author }) => author?.id === person.id)
  const row = detail?.person ?? ('activeDays' in person ? person : undefined)

  return (
    <div className="flex min-h-0 flex-1 flex-col gap-6 overflow-y-auto px-6 pb-6">
      {row && <PersonFigures person={row} days={days} />}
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
                            {/* Where it is, as two of theirs may share a title. */}
                            <span className="truncate text-sm text-kumo-subtle tabular-nums">
                              {[workspaceLine(gadget), plural(gadget.usersBesidesOwner, 'other using', 'others using'), plural(gadget.opens, 'open', 'opens')].filter(Boolean).join(' · ')}
                            </span>
                          </button>
                          {gadget.services.length > 0 && <ServiceStack label="Called" services={gadget.services.map((vendor) => vendorFace(services, vendor))} spaced />}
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
                      <Row
                        key={blueprint.ref}
                        start={blueprint.title}
                        end={[plural(blueprint.instantiations.value, 'copy', 'copies'), blueprint.saved !== undefined && `saved ${formatMoney(blueprint.saved)}`].filter(Boolean).join(' · ')}
                      />
                    ))}
                  </ul>
                )}
      </Part>
    </div>
  )
}

export type UsagePersonProps = {
  /**
   * Who is shown, or none, when it is closed: as a list has them, with their figures, or only who
   * they are, as a gadget's owner is, whose figures come with the read of them.
   */
  person?: NamedUser | AdminUsagePerson
  days: number
  onClose: () => void
}

/** One person's use of the deployment in the last `days` days, over the list they were chosen from; a gadget of theirs opens over it. */
export const UsagePerson = ({ person, days, onClose }: UsagePersonProps) => {
  const [gadget, setGadget] = useState<AdminUsageGadget>()
  const today = utcDay(Date.now())
  const row = person && 'activeDays' in person ? person : undefined
  return (
    <>
      <Dialog open={person !== undefined} onOpenChange={(open) => { if (!open) onClose() }} wide>
        {person && (
          <>
            <DialogHeader
              title={(
                <>
                  <span className="truncate">{person.name}</span>
                  {row?.isAdmin && <NameTag>Admin</NameTag>}
                </>
              )}
              parts={[
                `Last ${days} days`,
                person.id !== person.name && person.id,
                row && (row.lastActive ? `last active ${formatLastDay(row.lastActive, today).replace(/^(Today|Yesterday)$/, (word: string) => word.toLowerCase())}` : 'never active'),
                row && TIER_NAMES[row.tier],
              ].filter(Boolean)}
              onClose={onClose}
            />
            <PersonDetail person={person} days={days} onGadget={setGadget} />
          </>
        )}
      </Dialog>
      {/* Its owner is the one shown, so choosing them goes back to them. */}
      <UsageGadget gadget={gadget} days={days} onClose={() => setGadget(undefined)} onOwner={() => setGadget(undefined)} />
    </>
  )
}
