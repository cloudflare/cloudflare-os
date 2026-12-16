import { useState } from 'react'
import { AlertCircleIcon, SquareLock01Icon } from '@/components/icons'
import { cn } from '@cloudflare/kumo/utils'
import { Banner, Button, DropdownMenu, EmptyState, groupSurface, ListGroup, useNarrowScreen } from '@gadgets/ui'
import { ServiceLogo } from '@/components/ServiceLogo'
import { accessServices, serviceStanding, type ConfirmAccessAction, type ConfirmAccessIssue, type ConfirmAccessRow, type ConfirmAccessService } from './confirmAccess'

export type { ConfirmAccessAction, ConfirmAccessIssue, ConfirmAccessRow } from './confirmAccess'

// What a button says for what is wrong with the account chosen, and while it is being put right.
// `short` is for a phone, where it shares a line with what it is for.
const CALLS = {
  'signed-out': { label: 'Sign in again', short: 'Sign in', doing: 'Signing in…', says: 'Signed out. Choose it to sign in again' },
  'needs-access': { label: 'Give access', short: 'Allow', doing: 'Asking…', says: '' },
  refused: { label: 'Switch account', short: 'Switch', doing: '', says: '' },
} as const

/** What an account not given what a resource needs says of it in the menu. */
const accessWords = (missing: readonly string[]) => {
  const what = missing.length > 0 ? new Intl.ListFormat('en', { type: 'conjunction' }).format(missing) : undefined
  return what
    ? `Connected without ${what} access. Choose it to allow it.`
    : 'Connected without the access this needs. Choose it to allow it.'
}

// The two ways an account is chosen: for one resource, and for everything read at a service.
type Choosing = Pick<ConfirmAccessFormProps, 'onChoose' | 'onChooseForService'>

type AccountMenuProps = {
  /** What the account is chosen for, as the menu's name says it: a resource's title, or its service's name for all it reads there. */
  of: string
  accounts: ConfirmAccessRow['accounts']
  /** The one chosen, by id. */
  chosen?: number
  /** What is wrong with the one chosen, where something is. */
  issue?: ConfirmAccessIssue
  /** Connects another account at the service. */
  connect?: ConfirmAccessAction
  onChoose: (accountId: number) => void
  /** Said in place of an account where none is the one chosen: "Multiple accounts". */
  placeholder?: string
  /** On a phone, where what would put it right is said shorter. */
  compact?: boolean
  /** Under a service's name on a phone's card, as quiet as it and starting where it does. */
  inline?: boolean
  /** Only its chevron shows while the account will do, for one that is said elsewhere: a resource's, which its service's line names. */
  unnamed?: boolean
}

/**
 * The account something is shown with. Where it will do, its name, quiet, with a chevron that
 * opens in place to the user's other accounts there, ticked as chosen, and the way to connect
 * another; plain text where there is nothing else to choose. Where it will not, a button in its
 * place says what would put it right, and opens to the same accounts with that one first, saying
 * what is wrong with it: one signed out or not given access is chosen to put it right, and one
 * refused cannot be chosen, with the reason.
 */
const AccountMenu = ({ of, accounts, chosen, issue, connect, onChoose, placeholder = 'Choose an account', compact = false, inline = false, unnamed = false }: AccountMenuProps) => {
  const current = accounts.find(({ id }) => id === chosen)
  const fix = issue?.kind === 'signed-out' ? issue.signIn : issue?.kind === 'needs-access' ? issue.grant : undefined
  const pending = connect?.pending || fix?.pending
  const call = issue && CALLS[issue.kind]
  const named = call?.label ?? current?.name ?? placeholder
  const label = connect?.pending ? 'Connecting…' : fix?.pending && call ? call.doing : compact ? call?.short ?? named : named
  if (!issue && accounts.length === 1 && !connect) return <span className={cn('max-w-full min-w-0 truncate text-kumo-subtle', inline ? 'text-sm' : 'px-3')}>{label}</span>
  const others = accounts.filter(({ id }) => id !== current?.id)
  return (
    <DropdownMenu
      label={<span className={unnamed && !issue ? 'sr-only' : 'min-w-0 truncate'}>{label}</span>}
      caret
      aria-label={issue ? `${named} for ${of}` : `Account for ${of}: ${current?.name ?? named}`}
      triggerVariant={issue ? 'secondary' : 'ghost'}
      triggerClassName={cn(
        'max-w-full min-w-0',
        // On a phone's card, one that will do is the line under the service's name, as quiet as it.
        !issue && (inline ? '-ms-2 h-7 px-2 text-sm font-normal text-kumo-subtle' : 'px-3 font-normal text-kumo-subtle'),
        pending && 'pointer-events-none opacity-60',
      )}
      align={inline && !issue ? 'start' : 'end'}
      inPlace
    >
      {issue && current
        ? (
            <>
              <DropdownMenu.Item
                disabled={issue.kind === 'refused'}
                onSelect={fix?.onSelect}
                description={<span className="text-kumo-warning">{issue.kind === 'refused' ? issue.reason : issue.kind === 'needs-access' ? accessWords(issue.missing) : CALLS[issue.kind].says}</span>}
              >
                {issue.kind === 'refused' ? <span className="text-kumo-subtle">{current.name}</span> : current.name}
              </DropdownMenu.Item>
              {others.map(({ id, name, expired }) => (
                <DropdownMenu.Item key={id} onSelect={() => onChoose(id)} description={expired ? 'Signed out' : undefined}>{name}</DropdownMenu.Item>
              ))}
            </>
          )
        : accounts.length > 1 && <AccountChoices of={of} accounts={accounts} chosen={chosen} onChoose={onChoose} />}
      {(issue || accounts.length > 1) && connect && <DropdownMenu.Separator />}
      {connect && <DropdownMenu.Item onSelect={connect.onSelect}>Use another account</DropdownMenu.Item>}
    </DropdownMenu>
  )
}

// The user's accounts at a service as a menu's choices, the one chosen ticked, or none where there is not one.
const AccountChoices = ({ of, accounts, chosen, onChoose }: Pick<AccountMenuProps, 'of' | 'accounts' | 'chosen' | 'onChoose'>) => (
  <DropdownMenu.RadioGroup value={chosen === undefined ? '' : String(chosen)} onValueChange={(id) => onChoose(Number(id))} aria-label={`Account for ${of}`}>
    {accounts.map(({ id, name, expired }) => (
      <DropdownMenu.RadioItem key={id} value={String(id)}>{expired ? `${name} (signed out)` : name}</DropdownMenu.RadioItem>
    ))}
  </DropdownMenu.RadioGroup>
)

/**
 * The account one resource is shown with, at the end of its line, which says only what its
 * service's line does not. While the service's resources are all shown with one account, that is
 * nothing, but for a chevron under the service's own where the user has other accounts there,
 * which opens to them, to show this one with another; and for one the account was refused for,
 * the way to switch it, with why. Once they are shown with more than one, each says which, and
 * what is wrong with it.
 */
const ResourceAccount = ({ row, service, onChoose, compact = false }: { row: ConfirmAccessRow; service: ConfirmAccessService; onChoose: ConfirmAccessFormProps['onChoose']; compact?: boolean }) => {
  if (row.ownerOnly) {
    return (
      <span className="shrink-0 rounded-full bg-kumo-tint px-2.5 py-0.5 text-xs font-medium text-kumo-subtle">
        Private
      </span>
    )
  }
  // Its own to say: which account, once they differ, and that this one was refused for it.
  const own = service.several || row.issue?.kind === 'refused'
  if (!own && row.accounts.length < 2) return null
  // One menu whatever it says, so that the button the focus is on stays as an account is chosen
  // from it. The way to connect another is the service's, and here only where this one's will not do.
  return (
    <AccountMenu
      of={row.title}
      accounts={row.accounts}
      chosen={row.chosen}
      issue={own ? row.issue : undefined}
      connect={own && row.issue ? row.connect : undefined}
      onChoose={(id) => onChoose(row.key, id)}
      compact={compact}
      unnamed={!own}
    />
  )
}

// What a service reads, a line each: its name in full, as what tells two apart is often at its
// end, and the account it is shown with where that is its own to say.
const ResourceLines = ({ service, onChoose, compact = false }: { service: ConfirmAccessService; onChoose: ConfirmAccessFormProps['onChoose']; compact?: boolean }) => (
  <ul aria-label={`What it reads at ${service.name}`} className="flex flex-col">
    {service.rows.map((row) => (
      <li key={row.key} className={cn('flex items-center gap-3', !compact && 'ps-16 pe-3')}>
        <span className="min-w-0 flex-1 py-1 leading-snug wrap-anywhere text-kumo-default">{row.title}</span>
        <div className={cn('flex justify-end', row.issue || row.ownerOnly ? 'shrink-0' : 'max-w-[55%] min-w-0')}>
          <ResourceAccount row={row} service={service} onChoose={onChoose} compact={compact} />
        </div>
      </li>
    ))}
  </ul>
)

/**
 * One service, on a line of its own over what is read at it: its logo and name, and at its end
 * the account they are shown with, chosen once for them all, the way to connect one, or what
 * would put that account right. Its resources are under its name, each able to be shown with
 * another account (`ResourceAccount`).
 */
const ServiceGroup = ({ service, onChoose, onChooseForService }: { service: ConfirmAccessService } & Choosing) => {
  const { name, accounts, connect, issue, allPrivate } = service
  return (
    <section aria-label={name} className="flex flex-col pb-1 text-base">
      <header className="flex items-center gap-3 p-3 pb-1">
        <ServiceLogo name={name} src={service.logoUrl} color={service.color} small />
        <span className="min-w-0 flex-1 truncate font-medium text-kumo-default">{name}</span>
        {/* An account's name at most a little over half the line, so that a long one is cut short before the
            service's. What would put it right is said whole: the name gives way to it. */}
        {!allPrivate && accounts.length > 0 && (
          <div className={cn('flex justify-end', issue ? 'shrink-0' : 'max-w-[55%] min-w-0')}>
            <ServiceAccount service={service} onChooseForService={onChooseForService} />
          </div>
        )}
        {!allPrivate && accounts.length === 0 && connect && (
          <Button disabled={connect.pending} onClick={connect.onSelect} className="shrink-0">
            {connect.pending ? 'Connecting…' : 'Connect'}
          </Button>
        )}
      </header>
      <ResourceLines service={service} onChoose={onChoose} />
    </section>
  )
}

/**
 * The account a service's resources are shown with, chosen once for them all: choosing here
 * shows every one of them with it, those shown with another included. It names the account while
 * they share one, and says there are several once they do not.
 */
const ServiceAccount = ({ service, onChooseForService, issue = service.issue, compact = false, inline = false }: {
  service: ConfirmAccessService
  onChooseForService: ConfirmAccessFormProps['onChooseForService']
  /** What is wrong with the account, where it is not only what the service says of it. */
  issue?: ConfirmAccessIssue
  compact?: boolean
  inline?: boolean
}) => (
  <AccountMenu
    of={service.name}
    accounts={service.accounts}
    chosen={service.chosen}
    issue={issue}
    connect={service.connect}
    onChoose={(id) => onChooseForService(service.id, id)}
    placeholder={service.several ? 'Multiple accounts' : undefined}
    compact={compact}
    inline={inline}
  />
)

/**
 * On a phone, one card for each service, as a connection to it: its logo and name, and under the
 * name the account the resources are shown with, which opens to the others. Only where something
 * is to be done is there a button at its end: connecting one, or putting the one chosen right, for
 * them all, whose menu says what is wrong. The resources it reads are chips under that, those the
 * account will not do for in the warning's colour; where the user has more than one account
 * there, they are lines instead, each with the way to show it with another.
 */
const ServiceCard = ({ service, onChoose, onChooseForService, onTint }: { service: ConfirmAccessService; onTint: boolean } & Choosing) => {
  const { name, rows, accounts, connect, allPrivate } = service
  const each = accounts.length > 1
  const hurt = rows.filter((row) => !row.ownerOnly && row.issue)
  const refused = rows.find((row) => !row.ownerOnly && row.issue?.kind === 'refused')?.issue
  // With one account, what it was refused for has no line of its own to say so: it is said here, of all it was refused for.
  const issue = service.issue ?? (!each && refused ? { kind: 'refused' as const, reason: issueWords(refused, hurt.length) } : undefined)
  const current = accounts.find(({ id }) => id === service.chosen)
  return (
    <section aria-label={name} className={cn('flex flex-col gap-3 rounded-3xl p-4 text-base', onTint ? 'bg-kumo-base ring-1 ring-kumo-line' : 'bg-kumo-tint')}>
      <header className="flex items-center gap-3">
        <ServiceLogo name={name} src={service.logoUrl} color={service.color} small />
        <span className="flex min-w-0 flex-1 flex-col items-start leading-snug">
          <span className="max-w-full truncate font-medium text-kumo-default">{name}</span>
          {allPrivate
            ? <span className="max-w-full truncate text-sm text-kumo-subtle">Private to the owner</span>
            : accounts.length === 0 || issue
              ? <span className="max-w-full truncate text-sm text-kumo-subtle">{current?.name ?? 'Not connected yet'}</span>
              : <ServiceAccount service={service} onChooseForService={onChooseForService} compact inline />}
        </span>
        {!allPrivate && issue && <ServiceAccount service={service} issue={issue} onChooseForService={onChooseForService} compact />}
        {!allPrivate && accounts.length === 0 && connect && (
          <Button disabled={connect.pending} onClick={connect.onSelect} className="shrink-0">
            {connect.pending ? 'Connecting…' : 'Connect'}
          </Button>
        )}
      </header>
      {each
        ? <ResourceLines service={service} onChoose={onChoose} compact />
        : (
            <ul aria-label={`What it reads at ${name}`} className="flex flex-wrap gap-1.5">
              {rows.map((row) => (
                <li key={row.key} className={cn('flex max-w-full items-center gap-1 rounded-full px-3 py-1 text-sm', row.ownerOnly ? 'bg-kumo-tint text-kumo-subtle' : row.issue ? 'bg-kumo-warning-tint text-kumo-warning' : onTint ? 'bg-kumo-tint text-kumo-default' : 'bg-kumo-base text-kumo-default')}>
                  {!row.ownerOnly && row.issue && <AlertCircleIcon aria-hidden="true" className="size-3.5 shrink-0" />}
                  <span className="truncate">{row.title}</span>
                  {row.ownerOnly && <span className="shrink-0 text-xs text-kumo-subtle">· Private</span>}
                  {!row.ownerOnly && row.issue && <span className="sr-only">: {issueWords(row.issue, 1)}</span>}
                </li>
              ))}
            </ul>
          )}
    </section>
  )
}

/** What is wrong with the account chosen for a service's resources, said once for those it is wrong for. */
const issueWords = (issue: ConfirmAccessIssue, count: number) => {
  const these = count > 1 ? `${count} of these` : 'One of these'
  if (issue.kind === 'signed-out') return 'Signed out. Sign in again to use it.'
  if (issue.kind === 'needs-access') return accessWords(issue.missing).replace('Choose it to allow it.', 'Allow it to use it.')
  return `${these} ${count > 1 ? 'aren’t' : 'isn’t'} shared with this account.`
}

/**
 * What someone a workspace or gadget was shared with confirms before it opens: that their own
 * accounts can see what it reads, as whoever shared it could. Each service once, with the account
 * its resources are shown with, chosen once for them all, and under it each protected resource
 * once, however many of its connections read it, which can be shown with another account of
 * theirs. Asked again, it says which were refused. Put away any other way than confirming, it is
 * cancelled, which leaves it unopened.
 */
export type ConfirmAccessFormProps = {
  /** What is being opened, as a sentence names it: "Q3 planning", "this workspace". */
  what: string
  /** Asked again, for those that could not be confirmed with the accounts chosen. */
  again?: boolean
  /** The resources, undefined while the accounts and services are read. */
  rows?: ConfirmAccessRow[]
  /** Why the last thing asked for, connecting an account, say, did not go through. */
  problem?: string
  /** Shows one resource with an account, whatever the rest at its service are shown with. */
  onChoose: (key: string, accountId: number) => void
  /** Shows everything read at a service (`ConfirmAccessRow.service.id`) with one account, those shown with another included. */
  onChooseForService: (serviceId: string, accountId: number) => void
  /** Confirms with the accounts chosen, once each will do. */
  onConfirm: () => void
  /** What it is drawn on, which its list is raised from: a pane's tint, a page's base, or the window's canvas. */
  surface?: 'tint' | 'base' | 'canvas'
  /** Puts it away without confirming, which leaves it unopened: for where there is no other way out, as the whole window. */
  onCancel?: () => void
}

/**
 * What someone a workspace or gadget was shared with confirms before it opens: that their own
 * accounts can see what it reads, as whoever shared it could. It is the page, where what it opens
 * would be, in one column in its middle: what it asks, as the pane's notices say what they do
 * (`EmptyState`), the services, which scroll within about six and a half rows, and the way on
 * under them, held in sight at the bottom where the page scrolls, Try again where it is asked
 * again. Each service once, under its logo (`accessServices`), those with no account to show
 * their resources with first, then those whose account will not do, then the rest, each with the
 * account chosen for all it reads there, a choice of those they have, or the way to connect one,
 * and what would make the one chosen do, where it would not, in its place. Under it is what it
 * reads, each protected resource once, however many of its connections read it, which can be
 * shown with another of their accounts than the rest. Asked again, it says which were refused. In
 * a pane, going elsewhere is not confirming, so it has Cancel only where it is given one.
 */
export const ConfirmAccessForm = ({ what, again = false, rows, problem, onChoose, onChooseForService, onConfirm, surface = 'tint', onCancel }: ConfirmAccessFormProps) => {
  const narrow = useNarrowScreen()
  return (
    <section aria-label="Confirm your access" className="flex min-h-0 flex-1 flex-col overflow-y-auto">
      {/* Wide, only the list scrolls, within about six and a half rows or what room the rest leaves it,
          so what is asked and the way on stay where they are; the page scrolls only were it too short
          for a little of the list. Narrow, the page scrolls the cards instead, as one scroll within
          another is hard to take hold of there. */}
      <div className="m-auto flex w-full max-w-[31rem] flex-col gap-6 px-6 pt-10 md:max-h-full md:min-h-0">
        {/* Said as the pane's other notices say what it shows in place of the app, the same lock and all. */}
        <EmptyState size="section" onTint={surface === 'tint'} icon={SquareLock01Icon} title={headingOf(again, hasPrivate(rows))} description={descriptionOf(what, again, hasPrivate(rows))} className="shrink-0 py-0" />
        {/* Wide, the list's surface stays where it is, and what scrolls is the rows within it. It keeps
            a little of the list in sight however short the page, but no more than the list is: one
            row is shorter than that, and would have room left under it. */}
        <div className={cn('flex shrink-0 flex-col rounded-3xl md:max-h-[26rem] md:overflow-hidden md:shrink', rows && rows.length > 1 && 'md:min-h-32', !narrow && rows && groupSurface(surface === 'tint'))}>
          <div className="min-h-0 md:overflow-y-auto md:overscroll-contain">
            <Resources rows={rows} onChoose={onChoose} onChooseForService={onChooseForService} onTint={surface === 'tint'} narrow={narrow} />
          </div>
        </div>
        {problem && <div className="shrink-0"><Banner title={problem} /></div>}
        {/* Right under what is asked, and held at the bottom, what scrolls fading under it, where that runs past it; in the middle with no way back. */}
        <footer className={cn('sticky bottom-0 -mx-6 flex shrink-0 items-center gap-3 px-6 pb-8 before:pointer-events-none before:absolute before:inset-x-0 before:-top-6 before:h-6 before:bg-linear-to-t', FOOT[surface], onCancel ? 'justify-between' : 'justify-center')}>
          {onCancel && <Button variant="ghost" onClick={onCancel}>Cancel</Button>}
          <Button variant="primary" disabled={!readyAll(rows)} onClick={onConfirm}>{confirmWords(again)}</Button>
        </footer>
      </div>
    </section>
  )
}

// The foot's ground, and the fade over what scrolls under it, of what it is drawn on. Written out whole, for Tailwind to find.
const FOOT = { tint: 'bg-kumo-tint before:from-kumo-tint', base: 'bg-kumo-base before:from-kumo-base', canvas: 'bg-kumo-canvas before:from-kumo-canvas' }

const hasPrivate = (rows: readonly ConfirmAccessRow[] | undefined) => rows?.some((row) => row.ownerOnly) === true

const headingOf = (again: boolean, priv: boolean) => (again ? 'Some access couldn’t be confirmed' : priv ? 'You can’t open this yet' : 'Confirm your access')

const descriptionOf = (what: string, again: boolean, priv: boolean) => priv
  ? `Private resources are tied to the owner’s account and can’t be shared. Ask whoever shared ${what} to remove them.`
  : again
    ? `Your accounts can’t see everything ${what} reads yet. Fix the ones below, or ask whoever shared it for access.`
    : `${what[0]!.toUpperCase()}${what.slice(1)} was shared with you and reads what’s below. To open it, confirm that your own accounts can see these too.`

const confirmWords = (again: boolean) => (again ? 'Try again' : 'Confirm and open')

const readyAll = (rows: readonly ConfirmAccessRow[] | undefined) => rows !== undefined && rows.every((row) => row.ready)

/** The services, each with what is read at it, or that they are being read. */
const Resources = ({ rows, onChoose, onChooseForService, onTint, narrow }: Pick<ConfirmAccessFormProps, 'rows'> & Choosing & { onTint: boolean; narrow: boolean }) => {
  const services = rows && accessServices(rows)
  // What has no account to show its resources with first, then what is wrong with the one it has,
  // then what will do, in the order it was first had in, which putting one right does not change,
  // so that a service does not move away from the button just pressed.
  const [order, setOrder] = useState<string[]>()
  if (services && !order) setOrder(services.toSorted((a, b) => serviceStanding(a) - serviceStanding(b)).map(({ id }) => id))
  // One that turns up later goes last.
  const place = (id: string) => {
    const at = order?.indexOf(id) ?? -1
    return at === -1 ? Number.MAX_SAFE_INTEGER : at
  }
  if (!services) return <p role="status" className="appears-late grid min-h-24 place-items-center text-base text-kumo-subtle">Loading your accounts…</p>
  const sorted = services.toSorted((a, b) => place(a.id) - place(b.id))
  if (narrow) {
    return (
      <div role="group" aria-label="Protected resources" className="flex flex-col gap-3">
        {sorted.map((service) => <ServiceCard key={service.id} service={service} onChoose={onChoose} onChooseForService={onChooseForService} onTint={onTint} />)}
      </div>
    )
  }
  return <ListGroup label="Protected resources" onTint={onTint} bare>{sorted.map((service) => <ServiceGroup key={service.id} service={service} onChoose={onChoose} onChooseForService={onChooseForService} />)}</ListGroup>
}
