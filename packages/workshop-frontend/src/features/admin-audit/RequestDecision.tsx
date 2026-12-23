import { useId, useState } from 'react'
import { Button, useKumoToastManager } from '@cloudflare/kumo'
import type { RpcStub } from 'capnweb'
import {
  ADMIN_GRANT_LIFETIME_SECONDS,
  ADMIN_TRANSFER_LIFETIME_SECONDS,
  getAdminAccessErrorCode,
  getAdminGrantErrorCode,
  type AdminApi,
  type AdminContentRequest,
} from '@gadgets/workshop-shared/api'
import { logRpcFailure, rpcFailureDescription } from '../../rpcErrors'
import { formatFullTimestamp } from '../../utils/formatTimestamp'

// Names that differ only by the case of ASCII letters are one admin, as the deployment's list of
// admins matches them. It only names the denial: a requester withdraws their own request.
const asciiLowerCase = (name: string) => name.replace(/[A-Z]/g, (letter) => letter.toLowerCase())

// The server's own message for a refusal it names by code, which says what the admin can do about
// it. Undefined for any other failure.
const adminRefusalMessage = (err: unknown): string | undefined => {
  const code = getAdminAccessErrorCode(err) ?? getAdminGrantErrorCode(err)
  return code !== undefined && err instanceof Error ? err.message : undefined
}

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

/**
 * What an approved transfer came to, for whoever approved or requested it: the workspace changed
 * hands, or is held until its new owner opens it and is verified against its connections. A held
 * one gives the workspace's address, with no share key, for the admin to send its new owner:
 * neither may have the workspace in a list to copy it from.
 * Undefined for a request that is not an approved transfer the workspace has answered.
 */
export const transferOutcome = ({ state, transfer, workspaceId }: AdminContentRequest): string | undefined =>
  state !== 'approved' || transfer?.completed === undefined
    ? undefined
    : transfer.completed
      ? `${transfer.newOwner} now owns it.`
      // Said of the approval, not of now: what it held the workspace for can be replaced.
      : `As it was approved it was held for ${transfer.newOwner}: theirs once they open it and confirm their accounts, within ` +
        `${ADMIN_TRANSFER_LIFETIME_SECONDS / 3600} hours. A decision under way in it holds the ` +
        'change up, so if it is still not theirs after that, they open it again. '+
        'A later approval replaces this one, so see who its row in Workspaces waits for before sending the link. ' +
        `It is not in their list until then, so send them its link: ${window.location.origin}/workspace/${workspaceId}`

/**
 * Approve and Deny for a pending request to read a workspace's content without its owner, or to
 * transfer the workspace to a new owner, in its audit record's details and in the Workspaces
 * tab. A transfer is approved by a super admin, at any level: `approvable` is the caller's to
 * say.
 *
 * For a content access request: Only a super admin approves, so Approve is offered to one alone, on any
 * request, their own included; an admin who is not one is told the request waits for one. A
 * backend older than super admins says neither (`superAdmin` undefined) and lets any admin but the
 * requester approve, so there Approve is offered on another admin's request once `userId` is
 * known. The
 * signed-in admin's own request offers Withdraw, which denies it, in place of Deny. Below the
 * Content level (`approvable` false), where the server refuses an approval, only Deny or Withdraw
 * is offered, so a request left from before the level was lowered can still be cleared. Each
 * outcome is said in a toast, and `onDecided` is called once a decision settles, whatever it said,
 * so that the log loads again with the decision's record and without the request as pending. It
 * is given the request as an approval the server answered left it.
 */
export const RequestDecision = ({ admin, request, userId, approvable, superAdmin, replaces, onDecided }: {
  admin: RpcStub<AdminApi>
  request: AdminContentRequest
  /** Who an approved transfer of the workspace already waits for, where the caller knows: said
   * beside Approve, which replaces it. */
  replaces?: string
  /** The signed-in admin, by canonical user id, once confirmed. */
  userId: string | undefined
  /** Whether the level in force is Content, below which an approval is refused. */
  approvable: boolean
  /** Whether the signed-in admin is a super admin, the only kind the server lets approve;
   * undefined from a backend older than super admins. */
  superAdmin: boolean | undefined
  onDecided: (approved?: AdminContentRequest) => void
}) => {
  const toasts = useKumoToastManager()
  const consequencesId = useId()
  const replacesId = useId()
  const [deciding, setDeciding] = useState<Decision | null>(null)
  // Set once a decision went through: its buttons stay disabled until the reload takes them away.
  const [decided, setDecided] = useState(false)
  const own = userId !== undefined && asciiLowerCase(request.requestedBy) === asciiLowerCase(userId)
  const title = request.workspaceTitle || 'Untitled'
  const denial = own ? 'Withdraw' : 'Deny'
  const { transfer } = request
  // Several transfers wait side by side, so each control says which it decides.
  const which = transfer && `the transfer of ${title} (${request.workspaceId}) to ${transfer.newOwner}`
  const mayApprove = approvable && (superAdmin ?? (!own && userId !== undefined))

  const decide = async (decision: Decision) => {
    // Asked once: a second, while the first is on its way, would find the request decided.
    if (deciding !== null || decided) return
    setDeciding(decision)
    let answered: AdminContentRequest | undefined
    try {
      if (decision === 'approve') {
        const approved = answered = transfer
          ? await admin.approveOwnershipTransfer(request.id)
          : await admin.approveContentAccess(request.id)
        toasts.add(approved.state === 'failed'
          ? {
            // "failed" also covers a reply lost after the workspace may have given the grant, so the
            // title rules nothing out and the server's error says which it was.
            title: `Approval not confirmed: ${title}`,
            description: approved.error ??
              (transfer ? 'The workspace was not transferred.' : 'The workspace gave no grant.'),
            variant: 'error',
          }
          : {
            title: `Approved: ${title}`,
            description: transferOutcome(approved) ??
              `Admins can read its content for ${ADMIN_GRANT_LIFETIME_SECONDS / 3600} hours.`,
            variant: 'success',
          })
      } else {
        await (transfer ? admin.denyOwnershipTransfer(request.id) : admin.denyContentAccess(request.id))
        toasts.add({ title: `${own ? 'Withdrawn' : 'Denied'}: ${title}`, variant: 'success' })
      }
      setDecided(true)
    } catch (err) {
      const refusal = adminRefusalMessage(err)
      if (refusal === undefined) logRpcFailure('Failed to decide an admin’s request:', err)
      // A refusal the server names changed nothing. Any other failure of an approval is a reply
      // that never came: the server carries a claimed approval through all the same.
      toasts.add(decision === 'approve' && refusal === undefined
        ? {
          title: `Approval not confirmed: ${title}`,
          description: 'The reply never came, so it may have gone through. Check the Audit tab before trying again.',
          variant: 'error',
        }
        : {
          title: `Couldn’t ${decision === 'approve' ? 'approve' : denial.toLowerCase()} the request`,
          description: refusal ?? rpcFailureDescription(err),
          variant: 'error',
        })
    } finally {
      setDeciding(null)
    }
    onDecided(answered)
  }

  const busy = deciding !== null || decided
  return (
    <div className="mt-4 space-y-2 border-t border-kumo-line pt-3">
      <p className="text-sm text-kumo-subtle">
        {!approvable
          ? 'Inspection access is below Content, so it can’t be approved. It can be denied'
          : superAdmin === undefined
            ? own ? 'Your request is waiting for another admin to approve it' : 'Waiting for an admin to approve it'
            : superAdmin ? 'Waiting for approval' : 'Waiting for a super admin to approve it'},
        until <time dateTime={request.expiresAt.toISOString()}>{formatFullTimestamp(request.expiresAt)}</time>.
      </p>
      {/* Said beside Approve, which a super admin's click carries out with no further step. */}
      {transfer && mayApprove && (
        <p id={consequencesId} className="text-sm text-kumo-subtle break-words">
          Approving it: {transferConsequences(transfer)}
        </p>
      )}
      {transfer && mayApprove && replaces !== undefined && (
        <p id={replacesId} className="text-sm text-kumo-warning break-words">
          It replaces the transfer waiting for {replaces} to open it.
        </p>
      )}
      <div className="flex flex-wrap items-center gap-2">
        {mayApprove && (
          <Button
            variant="primary"
            size="sm"
            loading={deciding === 'approve'}
            disabled={busy}
            aria-label={which && `Approve ${which}`}
            // A click carries it out, so what it does is said with the button, not only before it.
            aria-describedby={transfer && `${consequencesId}${replaces === undefined ? '' : ` ${replacesId}`}`}
            onClick={() => void decide('approve')}
          >
            Approve
          </Button>
        )}
        <Button
          variant="secondary"
          size="sm"
          loading={deciding === 'deny'}
          disabled={busy}
          aria-label={which && `${denial} ${which}`}
          onClick={() => void decide('deny')}
        >
          {denial}
        </Button>
      </div>
    </div>
  )
}
