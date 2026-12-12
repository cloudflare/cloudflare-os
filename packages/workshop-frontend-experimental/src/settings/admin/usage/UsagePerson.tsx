import type { AdminUsagePerson } from '@gadgets/workshop-shared/api'
import { Cancel01Icon } from '@/components/icons'
import { ServiceStack } from '@/components/ServiceStack'
import { Button, Dialog, formatActivity } from '@gadgets/ui'
import { formatCount, formatLastActive, formatMaybeMoney, formatMoney, modelName, nameOfId, UNKNOWN } from './usageFigures'
import { ReadFailed } from './UsageList'
import { useServices } from './useServices'
import { useUsageRead } from './useUsageRead'

// The most of someone's gadgets the panel lists; more are counted after them.
const GADGETS_SHOWN = 50

const plural = (count: number, one: string, many: string) => `${formatCount(count)} ${count === 1 ? one : many}`

// A heading over one of the panel's lists.
const ListTitle = ({ children }: { children: string }) => <h3 className="text-sm font-medium text-kumo-default">{children}</h3>

/**
 * What one person did in the last `days` days, read from the lists the deployment keeps, as there
 * is no read of one person: their figures as the People list has them; the gadgets they own, most
 * used by others first, with the services each called; and the blueprints they published that were
 * copied in that time, with what those saved.
 */
const PersonDetail = ({ person, days }: { person: AdminUsagePerson; days: number }) => {
  const services = useServices()
  // Owners are searched by id among titles and names too, so only theirs are kept.
  const { value: gadgets, failed: gadgetsFailed, reload: reloadGadgets } = useUsageRead(JSON.stringify(['gadgets', person.id, days]), (admin) =>
    admin.getUsageGadgets({ days, query: person.id, sort: 'usersBesidesOwner', limit: GADGETS_SHOWN }))
  const { value: blueprints, failed: blueprintsFailed, reload: reloadBlueprints } = useUsageRead(JSON.stringify(['blueprints', days]), (admin) =>
    admin.getUsageBlueprints({ days }))
  const theirs = gadgets?.gadgets.filter(({ owner }) => owner?.id === person.id)
  const published = blueprints?.filter(({ author }) => author?.id === person.id)
  const serviceOf = (vendorId: string) => {
    const service = services.find(({ id }) => id === vendorId)
    return { name: service?.description.displayName ?? nameOfId(vendorId), logoUrl: service?.description.logo?.url, color: service?.description.color }
  }
  const called = [...new Set(theirs?.flatMap((gadget) => gadget.services))]

  const figures: [string, string][] = [
    ['Spend', formatMoney(person.spend)],
    ['Top model', person.topModel ? modelName(person.topModel) : UNKNOWN],
    ['Agent turns', formatCount(person.turns)],
    ['Workspaces', formatCount(person.workspaces)],
    ['Gadgets built', formatCount(person.gadgetsBuilt)],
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
      <section aria-label="Gadgets they own" className="flex flex-col gap-2">
        <div className="flex items-center justify-between gap-3">
          <ListTitle>Gadgets they own</ListTitle>
          {called.length > 0 && <ServiceStack label="Called" services={called.map(serviceOf)} />}
        </div>
        {gadgetsFailed !== undefined
          ? <ReadFailed what="their gadgets" onRetry={reloadGadgets} />
          : theirs === undefined
            ? <p role="status" className="appears-late text-sm text-kumo-subtle">Loading…</p>
            : theirs.length === 0
              ? <p className="text-sm text-kumo-subtle">None.</p>
              : (
                  <ul className="flex flex-col">
                    {theirs.map((gadget) => (
                      <li key={gadget.ref} className="flex items-center gap-3 border-t border-kumo-line py-2 first:border-t-0">
                        <div className="flex min-w-0 flex-1 flex-col">
                          <span className="truncate text-kumo-default">{gadget.title || 'Untitled'}</span>
                          <span className="text-sm text-kumo-subtle tabular-nums">
                            {plural(gadget.usersBesidesOwner, 'other using', 'others using')} · {plural(gadget.opens, 'open', 'opens')}
                          </span>
                        </div>
                        {gadget.services.length > 0 && <ServiceStack label="Called" services={gadget.services.map(serviceOf)} />}
                      </li>
                    ))}
                    {gadgets!.next !== undefined && <li className="border-t border-kumo-line py-2 text-sm text-kumo-subtle">The {GADGETS_SHOWN} most used by others are shown.</li>}
                  </ul>
                )}
      </section>
      <section aria-label="Their blueprints" className="flex flex-col gap-2">
        <ListTitle>Their blueprints copied in this time</ListTitle>
        {blueprintsFailed !== undefined
          ? <ReadFailed what="their blueprints" onRetry={reloadBlueprints} />
          : published === undefined
            ? <p role="status" className="appears-late text-sm text-kumo-subtle">Loading…</p>
            : published.length === 0
              ? <p className="text-sm text-kumo-subtle">None.</p>
              : (
                  <ul className="flex flex-col">
                    {published.map((blueprint) => (
                      <li key={blueprint.ref} className="flex items-baseline justify-between gap-3 border-t border-kumo-line py-2 first:border-t-0">
                        <span className="min-w-0 truncate text-kumo-default">{blueprint.title}</span>
                        <span className="shrink-0 text-sm text-kumo-subtle tabular-nums">
                          {plural(blueprint.instantiations.value, 'copy', 'copies')} · saved {formatMaybeMoney(blueprint.saved)}
                        </span>
                      </li>
                    ))}
                  </ul>
                )}
      </section>
    </div>
  )
}

export type UsagePersonProps = {
  /** Who is shown, or none, when it is closed. */
  person?: AdminUsagePerson
  days: number
  onClose: () => void
}

/** One person's use of the deployment in the last `days` days, over the People list. */
export const UsagePerson = ({ person, days, onClose }: UsagePersonProps) => {
  const now = new Date()
  return (
    <Dialog open={person !== undefined} onOpenChange={(open) => { if (!open) onClose() }} wide>
      {person && (
        <>
          <header className="flex items-start gap-3 p-6 pb-4">
            <div className="flex min-w-0 flex-1 flex-col gap-1 leading-snug">
              <Dialog.Title className="truncate text-lg font-medium text-kumo-default">{person.name}</Dialog.Title>
              <Dialog.Description className="text-sm text-kumo-subtle">
                {[
                  person.id !== person.name && person.id,
                  person.lastActive !== undefined && `Last active ${formatLastActive(person.lastActive, now, formatActivity).replace(/^(Just now|Yesterday)$/, (word) => word.toLowerCase())}`,
                  `${plural(person.activeDays, 'day', 'days')} active in the last ${days}`,
                ].filter(Boolean).join(' · ')}
              </Dialog.Description>
            </div>
            <Button variant="ghost" icon={<Cancel01Icon weight="bold" />} aria-label="Close" onClick={onClose} className="text-kumo-subtle hover:text-kumo-default focus-visible:text-kumo-default" />
          </header>
          <PersonDetail person={person} days={days} />
        </>
      )}
    </Dialog>
  )
}
