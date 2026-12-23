import { useState, type FormEvent } from 'react'
import { Cancel01Icon } from '@/components/icons'
import { ADMIN_TRANSFER_LIFETIME_SECONDS, MAX_ADMIN_ACCESS_REASON_LENGTH, type AdminWorkspaceRecord } from '@gadgets/workshop-shared/api'
import { Button, Dialog, Select, TextField } from '@gadgets/ui'

/** What the dialog asks for: who takes the workspaces over, what becomes of their owners, and why. */
export type TransferAsked = { newOwner: string; keepPreviousOwner: boolean; reason: string }

/** Why nothing can be asked for right now, which the dialog says in place of asking. */
export type TransferHold =
  /** What waits on the workspaces is not known, as while it is read again or after that failed. */
  | 'unknown'
  /** It was found changed as this was last asked for, which was not carried out. */
  | 'changed'
  /** Who owns the workspaces now could not be read as this was last asked for, which was not carried out: asking again reads it again. */
  | 'unchecked'

export type TransferDialogProps = {
  /** The workspaces to transfer. Not empty. */
  workspaces: readonly AdminWorkspaceRecord[]
  /** By workspace id, who an approved transfer already waits for, which this one's approval replaces; null where the last approval was not confirmed, so one may wait for someone. */
  heldFor: Readonly<Record<string, string | null>>
  /** The ids of those that can no longer be transferred, as a request came to wait on each or it changed hands since this opened. */
  ineligible: ReadonlySet<string>
  hold?: TransferHold
  /** Reads what is not known again, where the last read failed: offered in the dialog, so that what is written in it is kept. */
  onRetry?: () => void
  /** Whether the signed-in admin is a super admin, whose transfer needs nobody else. */
  superAdmin: boolean | undefined
  onCancel: () => void
  /** Makes the requests. Resolves, once they are made, with what is wrong with the new owner where that is why none could be, which the dialog stays open under. */
  onRequest: (asked: TransferAsked) => Promise<string | undefined>
}

const KEEP = 'keep'
const REMOVE = 'remove'

/**
 * Asks who takes over the chosen workspaces, what becomes of their owners, and why, and says what
 * a transfer does before it is asked for. A super admin's transfer is approved as it is asked
 * for, to themself included; anyone else's waits for a super admin. Ported from main's Workspaces
 * tab. Nothing is asked for while one of the workspaces can no longer be transferred, or what
 * waits on them is not known or was just found changed: the list says which, to be read first.
 */
export const TransferDialog = ({ workspaces, heldFor, ineligible, hold, onRetry, superAdmin, onCancel, onRequest }: TransferDialogProps) => {
  const [to, setTo] = useState('')
  const [previousOwner, setPreviousOwner] = useState<typeof KEEP | typeof REMOVE>(KEEP)
  const [reason, setReason] = useState('')
  // What is wrong is said only once asking is tried, so an untouched form isn't red.
  const [tried, setTried] = useState(false)
  const [pending, setPending] = useState(false)
  // What the server said of the new owner last asked for, until the field changes.
  const [refused, setRefused] = useState<string>()

  const newOwner = to.trim()
  const reasonProblem = reason.trim() === ''
    ? 'Enter a reason. Admins read it in the audit log.'
    : reason.trim().length > MAX_ADMIN_ACCESS_REASON_LENGTH ? `Keep the reason to ${MAX_ADMIN_ACCESS_REASON_LENGTH} characters or fewer.` : undefined
  const ownerProblem = newOwner === '' ? 'Enter the new owner.' : refused
  const owners = [...new Map(workspaces.map(({ owner }) => [owner.id, owner])).values()]
  const from = owners.length === 1 ? owners[0]!.name : 'their owners'
  const atOnce = superAdmin === true
  const blocked = ineligible.size > 0 || hold === 'unknown'

  const request = async (event: FormEvent) => {
    event.preventDefault()
    setTried(true)
    if (newOwner === '' || reasonProblem || blocked || pending) return
    setPending(true)
    try {
      setRefused(await onRequest({ newOwner, keepPreviousOwner: previousOwner === KEEP, reason: reason.trim() }))
    } finally {
      setPending(false)
    }
  }

  return (
    <Dialog open onOpenChange={(open) => { if (!open && !pending) onCancel() }}>
      <form noValidate onSubmit={(event) => void request(event)} className="flex min-h-0 flex-col">
        <header className="flex items-center gap-3 p-6 pb-3">
          <Dialog.Title className="min-w-0 flex-1 text-lg font-medium text-kumo-default">
            Transfer {workspaces.length} {workspaces.length === 1 ? 'workspace' : 'workspaces'}
          </Dialog.Title>
          <Dialog.Close render={(props) => <Button {...props} variant="ghost" icon={<Cancel01Icon weight="bold" />} aria-label="Close" disabled={pending} className="text-kumo-subtle hover:text-kumo-default focus-visible:text-kumo-default" />} />
        </header>
        <div className="grid min-h-0 grid-cols-1 gap-4 overflow-y-auto px-6 pb-1">
          <Dialog.Description className="text-base text-kumo-subtle wrap-anywhere">
            {owners.length === 1 ? `From ${owners[0]!.name} (${owners[0]!.id}).` : `From ${owners.length} owners.`}{' '}
            {atOnce ? 'You are a super admin, so this is approved as you ask for it.' : 'Nothing changes until a super admin approves it.'}
          </Dialog.Description>
          <ul aria-label="Workspaces to transfer" className="flex flex-col gap-2 rounded-(--surface-radius) bg-kumo-tint p-3">
            {workspaces.map((workspace) => (
              <li key={workspace.id} className="flex flex-col">
                <span className="text-base text-kumo-default wrap-anywhere">
                  {workspace.title || 'Untitled'}
                  {owners.length > 1 && <span className="text-kumo-subtle"> · from {workspace.owner.name}</span>}
                </span>
                <span className="font-mono text-xs text-kumo-subtle wrap-anywhere">{workspace.id}</span>
                {ineligible.has(workspace.id) && (
                  <span className="text-sm text-kumo-danger">A request is now waiting on this workspace, or it has changed hands or is no longer listed, so it can’t be transferred.</span>
                )}
                {heldFor[workspace.id] !== undefined && (
                  <span className="text-sm text-kumo-warning wrap-anywhere">
                    {atOnce ? 'This replaces' : 'Once approved, this replaces'}{' '}
                    {heldFor[workspace.id] === null
                      ? 'any transfer still waiting for a new owner to open it: the last approval was not confirmed.'
                      : `the transfer waiting for ${heldFor[workspace.id]} to open it.`}
                  </span>
                )}
              </li>
            ))}
          </ul>
          <div className="flex flex-col gap-1.5">
            <TextField
              label="New owner"
              placeholder="name@company.com"
              autoComplete="off"
              spellCheck={false}
              value={to}
              // What was asked for stays as it was asked while the answer is on its way.
              disabled={pending}
              invalid={tried && ownerProblem !== undefined}
              onValueChange={(value) => {
                setTo(value)
                setRefused(undefined)
              }}
            />
            {tried && ownerProblem && <span role="alert" className="text-sm text-kumo-danger">{ownerProblem}</span>}
          </div>
          <div className="flex flex-col gap-1.5">
            <span aria-hidden="true" className="text-sm font-medium text-kumo-default">Previous owner</span>
            <Select
              aria-label="Previous owner"
              value={previousOwner}
              options={[{ id: KEEP, label: 'Keep as a collaborator who can edit' }, { id: REMOVE, label: 'Remove from the workspace' }]}
              // What was asked for stays as it was asked while the answer is on its way.
              onValueChange={(next) => { if (!pending) setPreviousOwner(next) }}
            />
          </div>
          <div className="flex flex-col gap-1.5">
            <TextField label="Reason" rows={2} value={reason} disabled={pending} invalid={tried && reasonProblem !== undefined} onValueChange={setReason} />
            {tried && reasonProblem && <span role="alert" className="text-sm text-kumo-danger">{reasonProblem}</span>}
          </div>
          <section aria-label="What a transfer does" className="rounded-(--surface-radius) bg-kumo-tint p-4">
            <h3 className="text-sm font-medium text-kumo-default">Once approved</h3>
            <ul className="mt-2 flex list-disc flex-col gap-1.5 pl-5 text-sm text-kumo-subtle wrap-anywhere">
              <li>{newOwner || 'The new owner'} can open, share and delete each workspace.</li>
              <li>
                {previousOwner === KEEP
                  ? `Everyone keeps the access they were given. ${from === 'their owners' ? 'Their owners stay' : `${from} stays`} as a collaborator who can edit, and may have to confirm their accounts when they next open it.`
                  : `Everyone but ${from} keeps the access they were given.`}
              </li>
              {previousOwner === REMOVE && (
                <li>
                  Share links {from} made stop working, and so does every copy of anyone else’s link, so invitations sent with those have to be sent
                  again. A link someone else made keeps its original address, which still lets in anyone it was sent to, {from} included, until that
                  link is revoked.
                </li>
              )}
              <li>
                Connections people added keep running on the accounts that created them until replaced. Built-in ones are removed and set up again from
                the new owner’s accounts when they open the workspace. The admin connection is removed too, and only a new owner who is an admin can add
                it again. A gadget bound to either has to be bound again, scheduled tasks and other automations that ran through either have to be
                created again, and requests still waiting on either are rejected. What a removed connection read stays in the workspace’s history,
                where people with access who could not be verified against it can now see it.
              </li>
              <li>
                A workspace whose connections ask the new owner to choose an account changes hands once they open it and confirm their accounts. It is
                not in their list until then, so send them its link. If they don’t within {ADMIN_TRANSFER_LIFETIME_SECONDS / 3600} hours, it stays
                where it is.
              </li>
              <li>
                A workspace that still has the admin connection can only be taken over by a deployment admin. Anyone else cannot be verified against
                it, so the workspace stays where it is until that connection is removed.
              </li>
              <li>
                Admins’ access to its content follows its owner: the workspace’s own grant ends, the previous owner’s account-wide grant stops covering
                it and the new owner’s covers it, and a grant an approval gave stays until it runs out.
              </li>
              <li>A transfer of a workspace still waiting for another new owner to open it is replaced.</li>
              <li>Everyone’s open sessions reconnect, and members see who the new owner is.</li>
            </ul>
          </section>
        </div>
        <footer className="flex flex-col gap-3 p-6 pt-4">
          {!pending && ineligible.size > 0 && hold !== 'unknown' && (
            <p role="alert" className="text-sm text-kumo-danger">
              {ineligible.size === 1 ? 'One of these workspaces' : `${ineligible.size} of these workspaces`} can no longer be transferred, so nothing can be
              asked for. Close this and choose again.
            </p>
          )}
          {!pending && hold === 'changed' && ineligible.size === 0 && (
            <p role="alert" className="text-sm text-kumo-danger">
              What is waiting on these workspaces changed since this opened, so nothing was asked for. Check the list above, then ask again.
            </p>
          )}
          {!pending && hold === 'unchecked' && ineligible.size === 0 && (
            <p role="alert" className="text-sm text-kumo-danger">
              Couldn’t check who owns these workspaces now, so nothing was asked for. What you wrote is kept: ask again to check once more.
            </p>
          )}
          {!pending && hold === 'unknown' && (
            <p role="alert" className="flex flex-wrap items-center gap-3 text-sm text-kumo-danger">
              What is waiting on these workspaces, or who owns them now, isn’t known right now, so this can’t be asked for until it is.
              {onRetry && <Button type="button" variant="ghost" onClick={onRetry}>Try again</Button>}
            </p>
          )}
          <div className="flex justify-end gap-2">
            <Button type="button" disabled={pending} onClick={onCancel}>Cancel</Button>
            <Button type="submit" variant="primary" disabled={pending || blocked}>
              {pending ? 'Asking…' : atOnce ? 'Transfer' : 'Request transfer'}
            </Button>
          </div>
        </footer>
      </form>
    </Dialog>
  )
}
