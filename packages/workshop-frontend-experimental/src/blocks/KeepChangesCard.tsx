import { useId, useState, type MouseEvent, type ReactElement, type ReactNode } from 'react'
import { useIsPresent } from 'motion/react'
import { Collapsible } from '@cloudflare/kumo/primitives/collapsible'
import { Loader } from '@cloudflare/kumo'
import { cn } from '@cloudflare/kumo/utils'
import { ArrowDown01Icon, ArrowUpRight01Icon, GitMergeIcon, SecurityCheckIcon } from '@/components/icons'
import { Button, ConfirmMenu, Tooltip } from '@gadgets/ui'
import { Card } from '@/components/Card'
import { FormatIcon, type FormatIconName } from '@/components/FormatIcon'
import { ServiceLogo } from '@/components/ServiceLogo'
import { CardNote } from './CardNote'
import { sameRequests } from './sameRequests'
import { usePending, type ActionResult } from './usePending'
import '@/components/Disclosure.css'

/**
 * An app the changes are to: its title and its format's icon where they are known, and how many
 * of its files they change.
 */
export type KeepChangesApp = {
  gadgetId: number
  title?: string
  icon?: FormatIconName
  files?: number
  /** A worktree, private to the chat, which Review keeps by itself: listed, but not asked about. */
  worktree?: boolean
  /** The changes make it, rather than change one already there. */
  created?: boolean
}

/** An action keeping carries out: what it does, and where, with a link there where there is one. */
export type KeepChangesRequest = {
  /** Which action it is, for `onDenyRequest` to be told of. Left out, its row has no Deny, nor has a row it is counted in. */
  id?: number
  title: string
  resource?: { title: string; url?: string }
  /** Which item of what it goes through it changes, such as one file of a folder: two alike on different items are two rows. */
  item?: string
  /** The service it goes through, drawn by its logo, where it is known. */
  service?: { name: string; logoUrl?: string }
  /** The organization requires approval for it: what a chat in Auto asks about. */
  required?: boolean
  /** Part of what it will send is not in its description, which the card says beside its answers. */
  incomplete?: boolean
  /** Shows what it changes beside the chat, with the change marked, where its service draws that. */
  onOpen?: () => void
}

export type KeepChangesCardProps = {
  /** What else the changes do, one line each: "Connects “Tip Jar” to “Platform board”". */
  changes: string[]
  /** What to know before keeping them, where there is something: conflicts, a connection given. */
  reason?: string
  onKeep: () => ActionResult
  /** Edits are still on their way into them, which keeping now would leave out: Keep waits. */
  sending?: boolean
  /**
   * Why keeping cannot go ahead yet, in a few words, where it cannot: one of its actions failed
   * for good, and keeping would only fail on it again. Keep waits; Deny and Discard do not.
   */
  stuck?: string
  /** Throws them away, once the user has said so again: what is discarded is gone. */
  onDiscard: () => void
  /** The apps the changes are to, which are kept or discarded together. */
  apps?: KeepChangesApp[]
  /** Opens one of them beside the chat, to look it over before keeping them. */
  onOpen?: (gadgetId: number) => void
  /** It is open to what the changes are, which it is not to start with. */
  open: boolean
  onToggle: () => void
  /**
   * Keeps them, and has the chat keep what it changes from now on without asking: offered under
   * the question as "Keep, and let the agent act on its own", which does both at once, as Auto is as easily
   * switched back in the composer's menu. Left out where the chat keeps its changes already, or
   * may not.
   */
  onKeepAlways?: () => ActionResult
  /** The chat keeps its changes by itself, and held these back for the user: `reason` says why. */
  automatic?: boolean
  /** The actions keeping carries out, as the conversation lists them, which ask nothing themselves. */
  requests?: KeepChangesRequest[]
  /**
   * Denies them and keeps the rest, which is private to the chat: where they are all it asks
   * about, it asks about them in their own words, with Deny and Approve.
   */
  onDenyRequests?: () => ActionResult
  /**
   * Denies the actions of one row alone (`KeepChangesRequest.id`), and leaves the rest waiting:
   * offered on each row where the answers cannot tell it from the rest, which is wherever there
   * is more than one row. A row that stands for several alike denies them all, as it says how many.
   */
  onDenyRequest?: (ids: number[]) => ActionResult
  /**
   * The workspace has read sensitive data: where keeping carries out actions, the card says so
   * beside its answers, as each action's own card does, since one answer here approves them all.
   */
  restricted?: boolean
}

// A click on the card that is not on something of its own, nor among its answers (a disabled one
// lets the click through), nor the end of choosing text, nor one from a menu it opened, which is
// elsewhere on the page.
const onCard = (event: MouseEvent<HTMLElement>) =>
  event.target instanceof Element && event.currentTarget.contains(event.target) &&
  !event.target.closest('button, a, input, textarea, select, label, [role="button"], [role="menuitem"], [data-answers]') &&
  !window.getSelection()?.toString()

const plural = (count: number, one: string) => `${count} ${count === 1 ? one : `${one}s`}`

// A button's word, giving way to a spinner in the same room while what it does is under way.
const Busy = ({ working, children }: { working: boolean; children: string }) => (
  <>
    <span className={working ? 'invisible' : undefined}>{children}</span>
    {working && <span aria-hidden="true" className="absolute inset-0 grid place-items-center"><Loader size="sm" /></span>}
  </>
)

const plainTitle = (title: string) => title.replace(/[.?!]+$/, '')

const questionOf = (apps: readonly KeepChangesApp[]) =>
  apps.length > 1 ? `Keep changes to ${plural(apps.length, 'gadget')}?`
    : apps[0]?.title ? `Keep changes to ${apps[0].title}?` : 'Keep these changes?'

const AppRow = ({ app, onOpen }: { app: KeepChangesApp; onOpen?: (gadgetId: number) => void }) => {
  const content = (
    <>
      <span className="grid size-7 shrink-0 place-items-center rounded-lg bg-kumo-fill text-kumo-subtle">
        <FormatIcon name={app.icon} className="size-4" />
      </span>
      <span className="min-w-0 flex-1 truncate text-kumo-default">{app.title || 'Untitled gadget'}</span>
      <span className="shrink-0 text-sm text-kumo-subtle">{[app.created && 'New', app.files ? plural(app.files, 'file') : undefined].filter(Boolean).join(' · ')}</span>
    </>
  )
  if (!onOpen) return <span className="flex items-center gap-2.5 p-1.5 pe-3">{content}</span>
  return (
    <button
      type="button"
      onClick={() => onOpen(app.gadgetId)}
      className="group flex w-full cursor-pointer items-center gap-2.5 rounded-xl p-1.5 pe-3 text-left outline-none hover:bg-kumo-tint focus-visible:ring-2 focus-visible:ring-kumo-ring"
    >
      {content}
      <ArrowUpRight01Icon aria-hidden="true" weight="bold" className="size-4 shrink-0 text-kumo-subtle group-hover:text-kumo-default" />
    </button>
  )
}

// An action among them, drawn as an app's row is: the logo of the service it goes through, else
// the shield of an action card, in place of a format's icon, and where it goes, opened from the
// row: beside the chat where its service draws it, its change marked, as an app opens; else at its link.
// Several alike are one row, with how many beside what they do.
// A row with room at its end for its own Deny, which is beside what opens the row, not in it. A
// row with none keeps the room, so that every row ends where the others do.
const DeniedRow = ({ deny, children }: { deny?: ReactNode; children: ReactNode }) => (
  <span className="flex items-center gap-1">
    <span className="min-w-0 flex-1">{children}</span>
    <span className="flex w-16 shrink-0 justify-end">{deny}</span>
  </span>
)

const RequestRow = ({ request, count }: { request: KeepChangesRequest; count: number }) => {
  const { resource } = request
  const content = (
    <>
      <span className="grid size-7 shrink-0 place-items-center rounded-lg bg-kumo-fill text-kumo-subtle">
        {request.service ? <ServiceLogo bare name={request.service.name} src={request.service.logoUrl} /> : <SecurityCheckIcon aria-hidden="true" className="size-4" />}
      </span>
      {/* Where it goes is beside what it does where there is room, and under it where there is not. */}
      <span className="flex min-w-0 flex-1 flex-col @md:flex-row @md:items-center @md:gap-2.5">
        <span className="flex min-w-0 items-baseline gap-1.5 @md:flex-1">
          <span className="min-w-0 truncate text-kumo-default">{plainTitle(request.title)}</span>
          {count > 1 && <span className="shrink-0 text-sm text-kumo-subtle tabular-nums" aria-label={`${count} times`}>×{count}</span>}
        </span>
        {resource && <span className="truncate text-sm text-kumo-subtle @md:max-w-[45%] @md:shrink-0">{resource.title}</span>}
      </span>
    </>
  )
  if (request.onOpen) {
    return (
      <button
        type="button"
        onClick={request.onOpen}
        className="group flex w-full cursor-pointer items-center gap-2.5 rounded-xl p-1.5 pe-3 text-left outline-none hover:bg-kumo-tint focus-visible:ring-2 focus-visible:ring-kumo-ring"
      >
        {content}
        <ArrowUpRight01Icon aria-hidden="true" weight="bold" className="size-4 shrink-0 text-kumo-subtle group-hover:text-kumo-default" />
      </button>
    )
  }
  if (!resource?.url) return <span className="flex items-center gap-2.5 p-1.5 pe-3">{content}</span>
  return (
    <a
      href={resource.url}
      target="_blank"
      rel="noreferrer"
      className="group flex w-full items-center gap-2.5 rounded-xl p-1.5 pe-3 outline-none hover:bg-kumo-tint focus-visible:ring-2 focus-visible:ring-kumo-ring"
    >
      {content}
      <ArrowUpRight01Icon aria-hidden="true" weight="bold" className="size-4 shrink-0 text-kumo-subtle group-hover:text-kumo-default" />
    </a>
  )
}

/**
 * A chat's changes, waiting for the user at the end of the conversation, as nothing is kept until
 * someone keeps it: the question, with its two answers, which are for everything the chat changed
 * at once, as its changes are only kept or discarded whole. It opens to what they are, for
 * whoever does not remember what they asked for: what to know before keeping them, each app they
 * change, opened beside the chat from its row, and what else they do. Keep waits for edits still
 * on their way, which it would otherwise leave out. Where the question has no room for its
 * answers beside it, they come last, under what it opens to. Discarding asks again, as what is
 * discarded cannot be had back.
 */
export const KeepChangesCard = (props: KeepChangesCardProps) => {
  const id = useId()
  const [pending, run] = usePending()
  // Which answer is being carried out, which shows it working, and what was asked when it was
  // given: carrying it out changes what waits (the actions are applied before the code), and the
  // card says what was answered until it goes, rather than turning into another question meanwhile.
  const [pressed, setPressed] = useState<{ which: 'keep' | 'deny' | 'row'; row?: number; asked: KeepChangesCardProps }>()
  const answer = (which: 'keep' | 'deny' | 'row', action: () => ActionResult, row?: number) => {
    if (pending) return
    setPressed({ which, row, asked: props })
    run(action)
  }
  // Also while it leaves once answered, which it goes on drawing as it closes.
  const leaving = !useIsPresent()
  const working = pending || leaving ? pressed?.which : undefined
  const held = working && pressed ? { ...pressed.asked, open: props.open, onToggle: props.onToggle } : props
  const { changes, reason, onKeep, sending, onDiscard, apps = [], onOpen, open, onToggle, onKeepAlways, automatic, requests = [], onDenyRequests, onDenyRequest, stuck, restricted } = held
  const rows = sameRequests(requests)
  // One row is what the answers are about: its own Deny would say nothing they do not.
  const eachDenied = onDenyRequest && apps.length + rows.length > 1 ? onDenyRequest : undefined
  // Why Keep waits, where it does, said on the answers that keep.
  const waits = sending ? 'Your edits are still being saved' : stuck
  // What is asked about: the apps others use, not a worktree, which is the chat's own.
  const shared = apps.filter(({ worktree }) => !worktree)
  // In Auto, which keeps the rest by itself, the actions its organization requires approval for
  // are why it asks: they are what it asks about, and what else waits is kept with them.
  const required = automatic ? requests.filter((request) => request.required) : []
  const asked = required.length > 0 ? required : requests
  // Only actions: asked about as what they do, one by its title, more by how many.
  const onDeny = asked.length > 0 && (shared.length === 0 || required.length > 0) ? onDenyRequests : undefined
  // Apps and actions together: asked about as how many changes, which are said in short under it,
  // so that no part of what Keep does goes unsaid, each a row in what it opens to.
  const mixed = !onDeny && shared.length > 0 && requests.length > 0
  const question = onDeny ? (asked.length === 1 ? `${plainTitle(asked[0].title)}?` : `Approve ${plural(asked.length, 'action')}?`)
    : mixed ? `Keep ${plural(shared.length + requests.length, 'change')}?`
      : questionOf(shared.length > 0 ? shared : apps)
  // Under the question, quieter: why Auto asks, what the changes are, and the way to stop asking.
  // What Auto keeps with what it asks about is in what the card opens to, as it would be kept anyway.
  const notes = [
    // What Keep waits on someone for, said where a finger or the keyboard finds it, not on the button alone.
    stuck,
    required.length > 0 && 'Required by your organization',
    automatic && required.length === 0 && 'Held back from Auto',
    mixed && `${plural(shared.length, 'gadget')} and ${plural(requests.length, 'action')}`,
  ].filter((note) => typeof note === 'string')
  // Said whether the card is open or not, as the answer is there either way: what each action's
  // own card says before it is approved, since one answer here approves them all.
  const warns = restricted === true && requests.length > 0
  const unshown = requests.filter(({ incomplete }) => incomplete)
  const describedBy = [warns && `${id}-restricted`, unshown.length > 0 && `${id}-incomplete`, reason && `${id}-reason`].filter(Boolean).join(' ') || undefined
  return (
    // Beside the question where there is room, else under what it opens to, last, halving the width.
    // Inert as it leaves, so that an answer given elsewhere leaves no button of it live as it goes.
    <div className="@container" inert={leaving}>
      {/* As wide as a card gets whatever is in it, as what it opens to is wider than its question:
          opening it changes its height alone. */}
      <Card className="grid w-full cursor-pointer grid-cols-1 @md:grid-cols-[minmax(0,1fr)_auto] @md:gap-x-6" onClick={(event) => onCard(event) && onToggle()}>
        <Collapsible.Root open={open} onOpenChange={(next) => next !== open && onToggle()} className="contents">
          <section aria-labelledby={`${id}-title`} className="contents">
            <div className="flex min-w-0 items-center gap-3 self-center">
              <span className="grid size-9 shrink-0 place-items-center rounded-full bg-kumo-fill text-kumo-default">
                {/* Actions alone are asked about as an action card asks. */}
                {onDeny ? <SecurityCheckIcon aria-hidden="true" className="size-5" /> : <GitMergeIcon aria-hidden="true" className="size-5" />}
              </span>
              <div className="flex min-w-0 flex-col">
                <h3 id={`${id}-title`} className="flex min-w-0 font-medium text-kumo-default">
                  {/* The chevron follows the question's last word, wherever it wraps. */}
                  <Collapsible.Trigger className="group -mx-2 min-w-0 cursor-pointer rounded-2xl px-2 py-1 text-left break-words outline-none focus-visible:ring-2 focus-visible:ring-kumo-ring">
                    {question.slice(0, question.lastIndexOf(' ') + 1)}
                    {/* Never alone on a line: it goes with the last word. */}
                    <span className="whitespace-nowrap">
                      {question.slice(question.lastIndexOf(' ') + 1)}
                      <ArrowDown01Icon aria-hidden="true" weight="bold" className="ms-2 inline-block size-3.5 align-[-0.125em] text-kumo-default transition-transform group-data-panel-open:rotate-180 motion-reduce:transition-none" />
                    </span>
                  </Collapsible.Trigger>
                </h3>
                {notes.length > 0 && <span className="-mt-0.5 text-sm text-kumo-subtle">{notes.join(' · ')}</span>}
                {onKeepAlways && (
                  // A button of its own under the question, quieter than the answers, saying in full
                  // what it does at once: it answers the question too, and from now on the agent goes
                  // ahead in this chat (the composer's Changes: Auto), said as what the agent does.
                  // What Auto covers, and where it is switched back, is told on pointing and focus;
                  // why it waits, while it does, as the answers beside it say it.
                  <KeepAlwaysTip waits={waits}>
                    <Button
                      variant="ghost"
                      className="mt-1.5 h-auto min-h-7 w-fit rounded-full px-3 py-1 text-left text-sm font-normal whitespace-normal text-kumo-subtle ring-1 ring-kumo-line not-data-disabled:hover:bg-kumo-tint not-data-disabled:hover:text-kumo-default"
                      title={waits}
                      disabled={pending || waits !== undefined}
                      onClick={() => answer('keep', onKeepAlways)}
                    >
                      {onDeny ? 'Approve, and let the agent act on its own' : 'Keep, and let the agent act on its own'}
                    </Button>
                  </KeepAlwaysTip>
                )}
              </div>
            </div>
            {/* Read straight after the question, as they are set beside it; set out last where they are not. */}
            <div data-answers className="order-last grid grid-cols-2 gap-2 @md:order-none @md:col-start-2 @md:row-start-1 @md:flex @md:items-center">
              {onDeny ? (
                <Button variant="secondary" className="relative w-full @md:w-auto" disabled={sending || (working !== undefined && working !== 'deny')} title={sending ? 'Your edits are still being saved' : undefined} aria-busy={working === 'deny' || undefined} onClick={() => answer('deny', onDeny)}>
                  <Busy working={working === 'deny'}>Deny</Busy>
                </Button>
              ) : (
                <ConfirmMenu
                  label="Discard"
                  triggerVariant="secondary"
                  triggerClassName="w-full @md:w-auto"
                  title="Discard these changes?"
                  description="Everything this chat changed since its changes were last kept goes, and can’t be had back."
                  confirmLabel="Discard"
                  onConfirm={onDiscard}
                  disabled={pending}
                />
              )}
              {/* Working, it looks as it did, its word giving way to a spinner in the same room, and
                  takes no second press: carrying out actions can take a moment. */}
              <Button
                variant="primary"
                className="relative w-full @md:w-auto"
                disabled={waits !== undefined || (working !== undefined && working !== 'keep')}
                aria-busy={working === 'keep' || undefined}
                title={waits}
                aria-describedby={describedBy}
                onClick={() => answer('keep', onKeep)}
              >
                <Busy working={working === 'keep'}>{onDeny ? 'Approve' : 'Keep'}</Busy>
              </Button>
              <span role="status" className="sr-only">{working === 'keep' ? (onDeny ? 'Approving…' : 'Keeping changes…') : working ? 'Denying…' : ''}</span>
            </div>
            {/* Folded, what to know first still describes Keep, unseen. */}
            {reason && !open && <p id={`${id}-reason`} className="sr-only">{reason}</p>}
            {(warns || unshown.length > 0) && (
              <div className="flex flex-col gap-2 @md:col-span-2 @md:row-start-2">
                {warns && (
                  <CardNote id={`${id}-restricted`} tone="warning">
                    This workspace has read sensitive data. Read each request in full before approving: you are responsible for making sure none contains that data.
                  </CardNote>
                )}
                {unshown.length > 0 && (
                  <CardNote id={`${id}-incomplete`} tone="caution">
                    {requests.length === 1 ? 'Part of what this action will send isn’t shown.'
                      : unshown.length === 1 ? `Part of what “${plainTitle(unshown[0].title)}” will send isn’t shown.`
                        : `Part of what ${unshown.length} of these actions will send isn’t shown.`}
                  </CardNote>
                )}
              </div>
            )}
            <Collapsible.Panel className={cn('disclosure-panel @md:col-span-2', warns || unshown.length > 0 ? '@md:row-start-3' : '@md:row-start-2')}>
              <div className="-mx-4 flex flex-col gap-3 border-t border-kumo-line px-4 pt-3">
                {reason && open && <p id={`${id}-reason`} className="text-sm text-kumo-subtle">{reason}</p>}
                {(apps.length > 0 || requests.length > 0) && (
                  <ul aria-label={onDeny ? 'What approving does' : 'What keeping does'} className="-mx-1.5 flex flex-col gap-0.5">
                    {apps.map((app) => <li key={app.gadgetId}>{eachDenied ? <DeniedRow><AppRow app={app} onOpen={onOpen} /></DeniedRow> : <AppRow app={app} onOpen={onOpen} />}</li>)}
                    {rows.map(({ request, count, ids }, index) => (
                      <li key={index}>
                        {eachDenied ? (
                          <DeniedRow
                            deny={ids.length === count && (
                              // Quiet beside the row, as it is the lesser answer: for this row alone, and at
                              // once. One that stands for several says it denies them all.
                              <Button
                                variant="ghost"
                                className="relative h-7 px-2 text-sm font-normal text-kumo-subtle not-data-disabled:hover:text-kumo-default"
                                disabled={pending}
                                aria-busy={(working === 'row' && pressed?.row === index) || undefined}
                                aria-label={`Deny ${plainTitle(request.title)}${count > 1 ? `, all ${count}` : ''}`}
                                onClick={() => answer('row', () => eachDenied(ids), index)}
                              >
                                <Busy working={working === 'row' && pressed?.row === index}>{count > 1 ? 'Deny all' : 'Deny'}</Busy>
                              </Button>
                            )}
                          >
                            <RequestRow request={request} count={count} />
                          </DeniedRow>
                        ) : <RequestRow request={request} count={count} />}
                      </li>
                    ))}
                  </ul>
                )}
                {changes.length > 0 && (
                  <ul className="flex flex-col gap-1 text-sm text-kumo-default">
                    {changes.map((change) => <li key={change}>{change}</li>)}
                  </ul>
                )}
              </div>
            </Collapsible.Panel>
          </section>
        </Collapsible.Root>
      </Card>
    </div>
  )
}

const AUTO_TOLD = 'Turns on Auto for this chat: from now on the agent keeps its changes to gadgets and takes actions for you without asking, except where your organization requires it. Switch back under Changes in the composer.'

const KeepAlwaysTip = ({ waits, children }: { waits: string | undefined; children: ReactElement }) =>
  waits === undefined ? <Tooltip content={AUTO_TOLD}>{children}</Tooltip> : children
