import type { AdminUsageGadget, AdminUsageGadgetPage, AdminUsageOverview, AdminUsagePeoplePage, AdminUsagePerson, AdminUsageTier, AdminUsageVendor } from '@gadgets/workshop-shared/api'
import { utcDay } from './usageFigures'

// Insights reads the admin usage API as it is now defined, from a backend that may still answer as
// it did before: a last-active time in ms, tiers by days a week, gadgets' services as bare ids, and
// no weekly active people, adoption parts, admins or sharing. These fill what such a backend leaves
// out, so that the views can rely on the definitions; they change nothing a current backend sends.
// Remove them once every deployment's backend answers as defined.

type Loose<T> = { [K in keyof T]?: unknown }

const tierOf = (tiers: Loose<Record<AdminUsageTier | 'daily', number>>): Record<AdminUsageTier, number> => ({
  frequent: Number(tiers.frequent ?? tiers.daily ?? 0),
  weekly: Number(tiers.weekly ?? 0),
  occasional: Number(tiers.occasional ?? 0),
  inactive: Number(tiers.inactive ?? 0),
})

/** The overview, with what an older backend leaves out filled in. */
export const compatOverview = (overview: AdminUsageOverview): AdminUsageOverview => {
  const people = overview.people as AdminUsageOverview['people'] & Loose<AdminUsageOverview['people']>
  const zero = { value: 0, previous: 0 }
  const counted = (part: unknown) => (part as AdminUsageOverview['people']['builders'] | undefined) ?? zero
  const gadgetsOnly = counted(people.gadgetsOnly)
  return {
    ...overview,
    people: {
      ...people,
      gadgetsOnly,
      signedInOnly: people.signedInOnly === undefined
        ? { value: Math.max(0, people.active.value - people.builders.value - people.chattedOnly.value - gadgetsOnly.value), previous: 0 }
        : counted(people.signedInOnly),
      weeklyActive: Number(people.weeklyActive ?? 0),
      monthlyActive: Number(people.monthlyActive ?? 0),
      tiers: tierOf(people.tiers as Loose<Record<AdminUsageTier | 'daily', number>>),
    },
    byDay: overview.byDay.map((day) => ({ ...day, weeklyActive: Number((day as Loose<typeof day>).weeklyActive ?? 0) })),
  }
}

/** A person, with what an older backend leaves out filled in. */
export const compatPerson = (person: AdminUsagePerson): AdminUsagePerson => {
  const loose = person as Loose<AdminUsagePerson>
  return {
    ...person,
    isAdmin: loose.isAdmin === true,
    lastActive: typeof loose.lastActive === 'number' ? utcDay(loose.lastActive) : person.lastActive,
    tier: (loose.tier as AdminUsageTier | undefined) ?? (person.activeDays > 0 ? 'occasional' : 'inactive'),
  }
}

/** A page of people, each filled in as `compatPerson`. */
export const compatPeople = (page: AdminUsagePeoplePage): AdminUsagePeoplePage => ({ ...page, people: page.people.map(compatPerson) })

/** A gadget, with what an older backend leaves out filled in. */
export const compatGadget = (gadget: AdminUsageGadget): AdminUsageGadget => {
  const loose = gadget as Loose<AdminUsageGadget>
  return {
    ...gadget,
    services: (gadget.services as (AdminUsageVendor | string)[]).map((each) => (typeof each === 'string' ? { vendorId: each } : each)),
    sharing: (loose.sharing as AdminUsageGadget['sharing'] | undefined) ?? 'private',
    collaborators: Number(loose.collaborators ?? 0),
  }
}

/** A page of gadgets, each filled in as `compatGadget`. */
export const compatGadgets = (page: AdminUsageGadgetPage): AdminUsageGadgetPage => ({ ...page, gadgets: page.gadgets.map(compatGadget) })
