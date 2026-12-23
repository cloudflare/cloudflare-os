import { useState } from 'react'
import { Button, Dialog, Input, Radio, Textarea } from '@cloudflare/kumo'
import {
  ADMIN_TRANSFER_LIFETIME_SECONDS,
  MAX_ADMIN_ACCESS_REASON_LENGTH,
  type AdminWorkspaceRecord,
} from '@gadgets/workshop-shared/api'

/** What the dialog asks for: who takes the workspaces over, what becomes of their owners, and why. */
export type TransferRequest = { newOwner: string; keepPreviousOwner: boolean; reason: string }

const count = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`

/**
 * Asks who takes over the chosen workspaces, what becomes of their owners, and why, and says what
 * a transfer does before it is asked for. A super admin's transfer is approved as it is asked
 * for, to themself included; anyone else's waits for a super admin.
 *
 * `onRequest` makes the requests and resolves once they are made, with what is wrong with the new
 * owner when that is why none could be: the dialog then stays open and says so beside the field.
 */
export const TransferOwnershipDialog = ({ workspaces, heldFor, unconfirmed, onRetry, ineligible, changed, unchecked, superAdmin, onCancel, onRequest }: {
  workspaces: AdminWorkspaceRecord[]
  /** What waits on these workspaces is not known now, as while it is read again or after that
   * failed: nothing is asked for until it is, since `heldFor` may be missing someone. */
  unconfirmed: boolean
  /** Reads it again, where the last read failed: offered in the dialog, so that what is written
   * in it is kept. */
  onRetry?: () => void
  /** The ids of those among `workspaces` that can no longer be transferred, as a request came to
   * wait on each or it changed hands since this opened: nothing is asked for while there is one. */
  ineligible: ReadonlySet<string>
  /** What waits on these workspaces was found changed as this was last asked for, which was not
   * carried out: the list above shows it as it is now, to be asked for again. */
  changed: boolean
  /** Who owns these workspaces now could not be read as this was last asked for, which was not
   * carried out: asking again reads it again. */
  unchecked: boolean
  /** By workspace id, who an approved transfer already waits for, which this one's approval
   * replaces; null where the last approval was not confirmed, so one may wait for someone. */
  heldFor: Record<string, string | null>
  /** Whether the signed-in admin is a super admin, whose transfer needs nobody else. */
  superAdmin: boolean | undefined
  onCancel: () => void
  onRequest: (request: TransferRequest) => Promise<string | undefined>
}) => {
  const [to, setTo] = useState('')
  const [previousOwner, setPreviousOwner] = useState<'keep' | 'remove'>('keep')
  const [reason, setReason] = useState('')
  const [submitted, setSubmitted] = useState(false)
  const [busy, setBusy] = useState(false)
  // What the server said of the new owner last asked for, until the field changes.
  const [refused, setRefused] = useState<string>()

  const newOwner = to.trim()
  const toError = newOwner === '' ? 'Enter the new owner.' : refused
  const reasonError = reason.trim() === ''
    ? 'Enter a reason. Admins read it in the audit log.'
    : reason.trim().length > MAX_ADMIN_ACCESS_REASON_LENGTH
      ? `Keep the reason to ${MAX_ADMIN_ACCESS_REASON_LENGTH} characters or fewer.`
      : undefined

  const owners = [...new Map(workspaces.map(({ owner }) => [owner.id, owner])).values()]
  const from = owners.length === 1 ? owners[0].name : 'their owners'
  const recipient = newOwner || 'The new owner'
  const atOnce = superAdmin === true

  const request = async () => {
    setSubmitted(true)
    if (newOwner === '' || reasonError || unconfirmed || ineligible.size > 0) return
    setBusy(true)
    try {
      setRefused(await onRequest({
        newOwner, keepPreviousOwner: previousOwner === 'keep', reason: reason.trim(),
      }))
    } finally {
      setBusy(false)
    }
  }

  return (
    <Dialog.Root open onOpenChange={(open) => { if (!open && !busy) onCancel() }}>
      <Dialog className="responsive-dialog overflow-y-auto p-6" size="lg">
        <form
          className="grid grid-cols-1 gap-5"
          noValidate
          onSubmit={(event) => {
            event.preventDefault()
            void request()
          }}
        >
          <div className="space-y-1">
            <Dialog.Title className="text-lg font-semibold text-kumo-strong">
              Transfer {count(workspaces.length, 'workspace', 'workspaces')}
            </Dialog.Title>
            <Dialog.Description className="break-words text-sm text-kumo-subtle">
              {owners.length === 1
                ? `From ${owners[0].name} (${owners[0].id}).`
                : `From ${owners.length} owners.`}{' '}
              {atOnce
                ? 'You are a super admin, so this is approved as you ask for it.'
                : 'Nothing changes until a super admin approves it.'}
            </Dialog.Description>
          </div>

          <ul className="max-h-40 space-y-2 overflow-y-auto rounded-lg border border-kumo-line p-3" aria-label="Workspaces to transfer">
            {workspaces.map((workspace) => (
              <li key={workspace.id}>
                <span className="block text-sm text-kumo-default break-words">
                  {workspace.title || 'Untitled'}
                  {owners.length > 1 && <span className="text-kumo-subtle"> · from {workspace.owner.name}</span>}
                </span>
                <span className="block font-mono text-xs text-kumo-subtle break-all">{workspace.id}</span>
                {ineligible.has(workspace.id) && (
                  <span className="block text-sm text-kumo-danger break-words">
                    A request is now waiting on this workspace, or it has changed hands or is no
                    longer listed, so it can&rsquo;t be transferred.
                  </span>
                )}
                {heldFor[workspace.id] !== undefined && (
                  <span className="block text-sm text-kumo-warning break-words">
                    {atOnce ? 'This replaces' : 'Once approved, this replaces'}{' '}
                    {heldFor[workspace.id] === null
                      ? 'any transfer still waiting for a new owner to open it: the last approval was not confirmed.'
                      : `the transfer waiting for ${heldFor[workspace.id]} to open it.`}
                  </span>
                )}
              </li>
            ))}
          </ul>

          <Input
            label="New owner"
            placeholder="name@company.com"
            value={to}
            // What was asked for stays as it was asked while the answer is on its way.
            disabled={busy}
            onChange={(event) => { setTo(event.target.value); setRefused(undefined) }}
            error={submitted ? toError : undefined}
          />

          <Radio.Group
            legend="Previous owner"
            disabled={busy}
            value={previousOwner}
            onValueChange={(value) => setPreviousOwner(value)}
          >
            <Radio.Item label="Keep as a collaborator who can edit" value="keep" />
            <Radio.Item label="Remove from the workspace" value="remove" />
          </Radio.Group>

          <Textarea
            label="Reason"
            rows={2}
            disabled={busy}
            value={reason}
            onChange={(event) => setReason(event.target.value)}
            error={submitted ? reasonError : undefined}
          />

          <section className="rounded-lg bg-kumo-recessed p-4" aria-label="What a transfer does">
            <h3 className="text-sm font-semibold text-kumo-default">Once approved</h3>
            <ul className="mt-2 list-disc space-y-1.5 pl-5 text-sm text-kumo-subtle">
              <li>{recipient} can open, share and delete each workspace.</li>
              <li>
                {previousOwner === 'keep'
                  ? `Everyone keeps the access they were given. ${from === 'their owners' ? 'Their owners stay' : `${from} stays`} as a collaborator who can edit, and may have to confirm their accounts when they next open it.`
                  : `Everyone but ${from} keeps the access they were given.`}
              </li>
              {previousOwner === 'remove' && (
                <li>
                  Share links {from} made stop working, and so does every copy of anyone else&rsquo;s
                  link, so invitations sent with those have to be sent again. A link someone else
                  made keeps its original address, which still lets in anyone it was sent to,{' '}
                  {from} included, until that link is revoked.
                </li>
              )}
              <li>
                Connections people added keep running on the accounts that created them until
                replaced. Built-in ones are removed and set up again from the new owner&rsquo;s
                accounts when they open the workspace. The admin connection is removed too, and
                only a new owner who is an admin can add it again. A gadget bound to either has to
                be bound again, scheduled tasks and other automations that ran through either have
                to be created again, and requests still waiting on either are rejected. What a
                removed connection read stays in the workspace&rsquo;s history, where people with
                access who could not be verified against it can now see it.
              </li>
              <li>
                A workspace whose connections ask the new owner to choose an account changes hands
                once they open it and confirm their accounts. It is not in their list until then,
                so send them its link. If they don&rsquo;t within{' '}
                {ADMIN_TRANSFER_LIFETIME_SECONDS / 3600} hours, it stays where it is.
              </li>
              <li>
                A workspace that still has the admin connection can only be taken over by a
                deployment admin. Anyone else cannot be verified against it, so the workspace
                stays where it is until that connection is removed.
              </li>
              <li>
                Admins&rsquo; access to its content follows its owner: the workspace&rsquo;s own
                grant ends, the previous owner&rsquo;s account-wide grant stops covering it and the
                new owner&rsquo;s covers it, and a grant an approval gave stays until it runs out.
              </li>
              <li>
                A transfer of a workspace still waiting for another new owner to open it is
                replaced.
              </li>
              <li>Everyone&rsquo;s open sessions reconnect, and members see who the new owner is.</li>
            </ul>
          </section>

          {ineligible.size > 0 && !unconfirmed && !busy && (
            <p role="alert" className="text-sm text-kumo-danger">
              {ineligible.size === 1 ? 'One of these workspaces' : `${ineligible.size} of these workspaces`}{' '}
              can no longer be transferred, so nothing can be asked for. Close this and choose again.
            </p>
          )}
          {changed && ineligible.size === 0 && !unconfirmed && !busy && (
            <p role="alert" className="text-sm text-kumo-danger">
              What is waiting on these workspaces changed since this opened, so nothing was asked
              for. Check the list above, then ask again.
            </p>
          )}
          {unchecked && ineligible.size === 0 && !unconfirmed && !busy && (
            <p role="alert" className="text-sm text-kumo-danger">
              Couldn&rsquo;t check who owns these workspaces now, so nothing was asked for. What
              you wrote is kept: ask again to check once more.
            </p>
          )}
          {unconfirmed && !busy && (
            <p role="alert" className="text-sm text-kumo-danger">
              What is waiting on these workspaces, or who owns them now, isn&rsquo;t known right
              now, so this can&rsquo;t be asked for until it is.
              {onRetry && (
                <Button type="button" variant="secondary" size="sm" className="ml-2" onClick={onRetry}>Try again</Button>
              )}
            </p>
          )}
          <div className="flex justify-end gap-2">
            <Button type="button" variant="secondary" disabled={busy} onClick={onCancel}>Cancel</Button>
            <Button type="submit" variant="primary" loading={busy} disabled={(unconfirmed || ineligible.size > 0) && !busy}>
              {atOnce ? 'Transfer' : 'Request transfer'}
            </Button>
          </div>
        </form>
      </Dialog>
    </Dialog.Root>
  )
}
