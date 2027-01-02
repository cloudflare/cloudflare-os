import type { AdminContentRequest } from '@gadgets/workshop-shared/api'

const TIME = new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeStyle: 'short' })

// Names that differ only by the case of ASCII letters are one admin, as the deployment's list of
// admins matches them.
const sameAdmin = (one: string, other: string) => one.replace(/[A-Z]/g, (letter) => letter.toLowerCase()) === other.replace(/[A-Z]/g, (letter) => letter.toLowerCase())

/**
 * What came of a request that no longer waits, in a sentence, and whether it gave a grant. A
 * request its own requester denied was withdrawn. One that failed says why where the server did,
 * as it may have given a grant all the same (see AdminApi.approveContentAccess()). An approval
 * is recorded before the workspace is asked for the grant, so one with no grant yet is being
 * confirmed (`confirming`), not granted: the workspace may still refuse.
 */
export const requestOutcome = (request: AdminContentRequest): { text: string; granted: boolean; confirming?: true } => {
  const when = request.resolvedAt ? ` on ${TIME.format(request.resolvedAt)}` : ''
  const by = request.resolvedBy ?? 'an admin'
  switch (request.state) {
    case 'approved':
      return request.grantId === undefined
        ? { text: `Approved by ${by}${when}. The workspace has not confirmed the grant yet.`, granted: false, confirming: true }
        : { text: `Approved by ${by}${when}.`, granted: true }
    case 'denied':
      return { text: request.resolvedBy && sameAdmin(request.resolvedBy, request.requestedBy) ? `Withdrawn${when}.` : `Denied by ${by}${when}.`, granted: false }
    case 'failed':
      return { text: `Approved by ${by}${when}, but the grant was not confirmed${request.error ? `: ${request.error}` : '.'}`, granted: false }
    case 'expired':
      return { text: request.error ? `Lapsed: ${request.error}` : 'Lapsed with no decision.', granted: false }
    default:
      return { text: 'Waiting for a decision.', granted: false }
  }
}
