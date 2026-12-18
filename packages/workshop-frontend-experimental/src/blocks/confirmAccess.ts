/** Something the form does at a service, under way while `pending`. */
export type ConfirmAccessAction = { pending: boolean; onSelect: () => void }

/**
 * What keeps the account chosen for a resource from doing: its sign-in ran out (`signed-out`), it
 * was not given the kind of access the resource needs (`needs-access`), or the service refused it
 * for the resource, in the service's or the overseer's own words (`refused`). The first two are
 * the account's, the same for whatever it is chosen for at its service; the last is the resource's.
 */
export type ConfirmAccessIssue =
  | { kind: 'signed-out'; signIn: ConfirmAccessAction }
  | { kind: 'needs-access'; /** What it was not given, by the service's names for it: "Channels". */ missing: string[]; grant: ConfirmAccessAction }
  | { kind: 'refused'; reason: string }

/** One protected resource, as the form asks about it. */
export type ConfirmAccessRow = {
  key: string
  title: string
  /** The service it is read at, which the form asks about once for all it reads there. */
  service: { id: string; name: string; logoUrl?: string; color?: string }
  /** The user's accounts at its service, by the name they know each by. */
  accounts: { id: number; name: string; expired: boolean }[]
  /** The one chosen, by id. */
  chosen?: number
  /** Private to the connected account owner; no account of the viewer's can observe it. */
  ownerOnly?: boolean
  /** The one chosen will do: signed in, given the access it needs, and not the one just refused. */
  ready: boolean
  /** What is wrong with the one chosen, where something is, and what puts it right. */
  issue?: ConfirmAccessIssue
  /**
   * Connects an account at its service, or another one, asking for what this resource needs
   * alone. Absent for a service that sets itself up.
   */
  connect?: ConfirmAccessAction
  /** The same for the service's own line: asking for what everything read there needs, so that the one account will do for it all. */
  connectService?: ConfirmAccessAction
}

/** A service, with what is read at it: the account is chosen once for them all, and again for any one of them. */
export type ConfirmAccessService = {
  id: string
  name: string
  logoUrl?: string
  color?: string
  accounts: ConfirmAccessRow['accounts']
  /** Its resources, in the order they were given. */
  rows: ConfirmAccessRow[]
  /** The account every one of them is shown with, where they are all shown with the one. */
  chosen?: number
  /** They are shown with more than one account, so that none is the service's. */
  several: boolean
  /**
   * What is wrong with the one account they are all shown with that is the account's to put right,
   * said once for them all. What a single resource was refused for is that resource's to say.
   */
  issue?: Exclude<ConfirmAccessIssue, { kind: 'refused' }>
  /** Every resource read at this service is private to the owner, so no account choice can resolve it. */
  allPrivate: boolean
  connect?: ConfirmAccessAction
}

/**
 * The resources under the service each is read at, the services in the order their first resource
 * was given in: what the form asks about once for a service, and what it shows of each resource.
 */
export const accessServices = (rows: readonly ConfirmAccessRow[]): ConfirmAccessService[] => {
  const byService = new Map<string, ConfirmAccessRow[]>()
  for (const row of rows) byService.set(row.service.id, [...(byService.get(row.service.id) ?? []), row])
  return [...byService.values()].map((raw) => {
    const read = raw.map((row) => (row.ownerOnly && row.issue ? { ...row, issue: undefined } : row))
    const [first] = read
    const selectable = read.filter((row) => !row.ownerOnly)
    const allPrivate = selectable.length === 0
    const lead = selectable[0] ?? first
    const one = !allPrivate && selectable.every(({ chosen }) => chosen === lead.chosen) ? lead.chosen : undefined
    return {
      ...first.service,
      accounts: lead.accounts,
      rows: read,
      chosen: one,
      several: !allPrivate && one === undefined && selectable.some(({ chosen }) => chosen !== undefined),
      issue: one === undefined ? undefined : selectable.map(({ issue }) => issue).find(isAccounts),
      allPrivate,
      connect: allPrivate ? undefined : (lead.connectService ?? lead.connect),
    }
  })
}

// What is wrong is the account's, wherever it is chosen, rather than one resource's.
const isAccounts = (issue: ConfirmAccessIssue | undefined): issue is Exclude<ConfirmAccessIssue, { kind: 'refused' }> =>
  issue !== undefined && issue.kind !== 'refused'

// How much is left to do for a resource: private or connect an account, put the one chosen right, or nothing.
const rowStanding = ({ ownerOnly, accounts, issue }: ConfirmAccessRow) => (ownerOnly || accounts.length === 0 ? 0 : issue ? 1 : 2)

/**
 * Where a service comes among the others: those with no account to show their resources with
 * first, then those where an account chosen will not do, then the rest.
 */
export const serviceStanding = ({ rows }: Pick<ConfirmAccessService, 'rows'>) => Math.min(...rows.map(rowStanding))
