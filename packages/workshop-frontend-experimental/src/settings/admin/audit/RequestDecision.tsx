import { useState } from 'react'
import {
  ADMIN_GRANT_LIFETIME_SECONDS, ADMIN_TRANSFER_LIFETIME_SECONDS, getAdminAccessErrorCode,
  getAdminGrantErrorCode, type AdminContentRequest,
} from '@gadgets/workshop-shared/api'
import { Button, ConfirmMenu } from '@gadgets/ui'
import { useConnectionNotice } from '@/rpc/ConnectionNoticeContext'
import { messageOf } from '../../useAttempt'
import type { AdminCapability } from '../AdminContext'

const TIME = new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeStyle: 'short' })

// Names that differ only by the case of ASCII letters are one admin, as the deployment's list of
// admins matches them. It only names the denial: a requester withdraws their own request.
const asciiLowerCase = (name: string) => name.replace(/[A-Z]/g, (letter) => letter.toLowerCase())

type Decision = 'approve' | 'deny'

/** What approving a transfer does that cannot be taken back, for whoever is about to approve it. */
export const transferConsequences = (transfer: NonNullable<AdminContentRequest['transfer']>): string =>
  `${transfer.newOwner} becomes the owner at once, or once they open it and confirm their accounts. ` +
  'Built-in connections and the admin connection are removed: a gadget bound to one has to be bound again, ' +
  'scheduled tasks and other automations on one have to be created again, and requests waiting on one are rejected. ' +
  'What a removed connection read stays in its history, where people with access who could not be verified against it can now see it. ' +
  'Connections people added keep running on the accounts that created them, the previous owner’s included, until replaced. ' +
  'While it still has the admin connection, only a deployment admin can take it over: for anyone else it stays where it is. ' +
  'A transfer of it still waiting for another new owner to open it is replaced. ' +
  'Admins’ access to its content follows its owner: the workspace’s own grant ends, the previous owner’s account-wide grant stops covering it and the new owner’s covers it, and a grant an approval gave stays until it runs out. ' +
  (transfer.keepPreviousOwner
    ? 'The previous owner stays as a collaborator who can edit, and may have to confirm their accounts when they next open it.'
    : 'The previous owner loses access, and the share links they made and every copy of anyone’s link stop working. ' +
      'A link someone else made keeps its original address, which still lets in anyone it was sent to, the previous owner included, until that link is revoked.')

/** What came of a decision, as the log says it once the decision has settled, with the request as an approval the server answered left it. */
export type DecisionOutcome = { text: string; failed: boolean; approved?: AdminContentRequest }

export type RequestDecisionProps = {
  admin: AdminCapability
  request: AdminContentRequest
  /** The signed-in admin, by canonical user id. */
  userId: string
  /** Whether the level in force is Content, below which an approval is refused. */
  approvable: boolean
  /** Whether the signed-in admin is a super admin, the only kind the server lets approve;
   * undefined from a backend older than super admins. */
  superAdmin: boolean | undefined
  /** Who an approved transfer of the workspace already waits for, where the caller knows: said with what approving does, as it replaces it. */
  replaces?: string
  /** Called once a decision settles, whatever came of it, so that the log loads again. */
  onDecided: (outcome: DecisionOutcome) => void
}

/**
 * Approve and Deny for a pending request to read a workspace's content without its owner, in its
 * audit record's details. Only a super admin approves, so Approve is offered to one alone, on any
 * request, their own included; an admin who is not one is told the request waits for one. A
 * backend older than super admins says neither (`superAdmin` undefined) and lets any admin but the
 * requester approve, so there Approve is offered on another admin's request. The
 * signed-in admin's own request offers Withdraw, which denies it, in place of Deny. Below Content
 * (`approvable` false), where the server refuses an approval, only Deny or Withdraw is offered, so
 * a request left from before the level was lowered can still be cleared. Ported from main's Audit tab, which said each outcome in a toast:
 * here it goes to `onDecided`, as the row may be gone once the log loads again.
 *
 * A request to transfer the workspace (`request.transfer`) is decided here too, by its own
 * methods: a super admin approves it, at any level.
 */
export const RequestDecision = ({ admin, request, userId, approvable, superAdmin, replaces, onDecided }: RequestDecisionProps) => {
  const notice = useConnectionNotice()
  const [deciding, setDeciding] = useState<Decision>()
  // Set once a decision went through: its buttons stay disabled until the reload takes them away.
  const [decided, setDecided] = useState(false)
  const own = asciiLowerCase(request.requestedBy) === asciiLowerCase(userId)
  const title = request.workspaceTitle || 'Untitled'
  const denial = own ? 'Withdraw' : 'Deny'
  const { transfer } = request
  const mayApprove = approvable && (superAdmin ?? !own)

  const decide = async (decision: Decision) => {
    // Asked once: the question's menu can still be opened from the keyboard while the first is
    // on its way, and a second would find the request decided.
    if (deciding !== undefined || decided) return
    if (notice?.blocked()) return
    setDeciding(decision)
    let outcome: DecisionOutcome
    try {
      if (decision === 'approve') {
        const approved = transfer
          ? await admin.approveOwnershipTransfer(request.id)
          : await admin.approveContentAccess(request.id)
        const given = approved.transfer === undefined
          ? `admins can read its content for ${ADMIN_GRANT_LIFETIME_SECONDS / 3600} hours.`
          : approved.transfer.completed
            ? `${approved.transfer.newOwner} now owns it.`
            : `as it was approved it was held for ${approved.transfer.newOwner}: theirs once they open it and confirm their accounts, within ${ADMIN_TRANSFER_LIFETIME_SECONDS / 3600} hours. A decision under way in it holds the change up, so if it is still not theirs after that, they open it again. A later approval replaces this one, so see who its row in Workspaces waits for before sending the link. It is not in their list until then, so send them its link: ${window.location.origin}/workspace/${approved.workspaceId}`
        // "failed" also covers a reply lost after the workspace may have given the grant, so this
        // rules nothing out, and the server's error says which it was.
        outcome = approved.state === 'failed'
          ? { text: `Approval of ${title} not confirmed: ${approved.error ?? (transfer ? 'the workspace was not transferred.' : 'the workspace gave no grant.')}`, failed: true, approved }
          : { text: `Approved ${title}: ${given}`, failed: false, approved }
      } else {
        await (transfer ? admin.denyOwnershipTransfer(request.id) : admin.denyContentAccess(request.id))
        outcome = { text: `${own ? 'Withdrew' : 'Denied'} the request for ${title}.`, failed: false }
      }
      setDecided(true)
    } catch (error) {
      // A refusal the server names changed nothing. Any other failure of an approval is a reply
      // that never came: the server carries a claimed approval through all the same.
      const named = getAdminAccessErrorCode(error) ?? getAdminGrantErrorCode(error)
      outcome = decision === 'approve' && named === undefined
        ? { text: `Approval of ${title} not confirmed: the reply never came, so it may have gone through. Check the log before trying again.`, failed: true }
        : { text: `Couldn’t ${decision === 'approve' ? 'approve' : denial.toLowerCase()} the request for ${title}: ${messageOf(error)}`, failed: true }
    } finally {
      setDeciding(undefined)
    }
    onDecided(outcome)
  }

  const busy = deciding !== undefined || decided
  return (
    <div className="flex flex-col gap-2 border-t border-kumo-line pt-3">
      <p className="text-sm text-kumo-subtle">
        {!approvable
          ? 'Inspection access is below Content, so it can’t be approved. It can be denied'
          : superAdmin === undefined
            ? own ? 'Your request is waiting for another admin to approve it' : 'Waiting for an admin to approve it'
            : superAdmin ? 'Waiting for approval' : 'Waiting for a super admin to approve it'}
        , until <time dateTime={request.expiresAt.toISOString()}>{TIME.format(request.expiresAt)}</time>.
      </p>
      <div className="flex flex-wrap items-center gap-2">
        {/* A transfer cannot be taken back, so its approval is asked for twice, with what it does. */}
        {mayApprove && transfer && (
          <ConfirmMenu
            label={deciding === 'approve' ? 'Approving…' : 'Approve…'}
            // With its id, which tells apart two workspaces of one title, owner and recipient: in
            // the question, which stays in view beside the buttons however long what follows is.
            title={`Give ${title} (${request.workspaceId}) to ${transfer.newOwner}?`}
            description={`${transferConsequences(transfer)}${replaces === undefined ? '' : ` It replaces the transfer waiting for ${replaces} to open it.`}`}
            confirmLabel="Approve"
            triggerVariant="primary"
            side="bottom"
            align="start"
            disabled={busy}
            onConfirm={() => void decide('approve')}
          />
        )}
        {mayApprove && !transfer && (
          <Button variant="primary" disabled={busy} onClick={() => void decide('approve')}>
            {deciding === 'approve' ? 'Approving…' : 'Approve'}
          </Button>
        )}
        <Button disabled={busy} onClick={() => void decide('deny')}>
          {deciding === 'deny' ? `${denial === 'Deny' ? 'Denying' : 'Withdrawing'}…` : denial}
        </Button>
      </div>
    </div>
  )
}
