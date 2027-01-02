import type { FeedbackReportEntry } from '@gadgets/workshop-shared/api'
import { unsentWork } from '@/hooks/unsentWork'

/** What is written and not yet sent in a feedback report's thread, and who it is for. */
export type ReportDraft = { text: string; visibility: FeedbackReportEntry['visibility'] }

/** How sending an entry ended: whether it was added, and why not where that is known. */
export type ReportSendOutcome = { sent: boolean; problem?: string }

/** What is written and not sent in each report's thread, by report, and what of it is on its way. */
export type ReportDrafts = {
  /** The draft kept for a report, if it has one, with why it was not added where a send of it failed. */
  of: (reportId: string) => (ReportDraft & { problem?: string }) | undefined
  /** Keeps a report's draft, or drops it once nothing is written. */
  keep: (reportId: string, draft: ReportDraft) => void
  /** What is being sent to a report's thread now, and how that ends, for a composer shown meanwhile to wait on. */
  sendingOf: (reportId: string) => { draft: ReportDraft; settled: Promise<ReportSendOutcome> } | undefined
  /**
   * Takes what is being sent out of a report's draft, as it is no longer one to start from, and
   * gives back the way to say how it ended: sent, it is gone, and whatever was written since
   * is left as it is; not sent, it is the draft again, with why, unless another has been
   * written since.
   */
  sending: (reportId: string, draft: ReportDraft) => (outcome: ReportSendOutcome) => void
  /** Drops them all, as whatever kept them goes. What is still on its way then restores nothing. */
  clear: () => void
}

/**
 * Somewhere to keep what admins write in feedback reports' threads until it is sent, for whatever
 * outlasts the Reports part to hold: a report's ways to an account, a workspace and the Audit log
 * leave that part, which takes the composer with it, and coming back finds what was written, and
 * what is still being sent. A draft that is kept, and an entry on its way, are unsent work
 * (`unsentWork`), so the page does not reload itself under them.
 */
export const createReportDrafts = (): ReportDrafts => {
  const kept = new Map<string, { draft: ReportDraft; problem?: string; release: () => void }>()
  const onTheirWay = new Map<string, { draft: ReportDraft; settled: Promise<ReportSendOutcome> }>()
  // Counted up each time they are all dropped, for a send that ends after to restore nothing.
  let cleared = 0
  const drop = (reportId: string) => {
    kept.get(reportId)?.release()
    kept.delete(reportId)
  }
  return {
    of: (reportId) => {
      const held = kept.get(reportId)
      return held && { ...held.draft, ...(held.problem !== undefined && { problem: held.problem }) }
    },
    keep: (reportId, draft) => {
      if (draft.text.trim() === '') return drop(reportId)
      kept.set(reportId, { draft, release: kept.get(reportId)?.release ?? unsentWork.hold() })
    },
    sendingOf: (reportId) => onTheirWay.get(reportId),
    sending: (reportId, draft) => {
      // Unsent until it settles, whether or not what sent it is still there. Held before the
      // draft's own hold is let go of, and let go of only after one is held again, so that there
      // is no moment with none: what waits for no unsent work, to reload the page, goes at once.
      const release = unsentWork.hold()
      if (kept.get(reportId)?.draft.text.trim() === draft.text.trim()) drop(reportId)
      const since = cleared
      let settle!: (outcome: ReportSendOutcome) => void
      const sent = { draft, settled: new Promise<ReportSendOutcome>((resolve) => { settle = resolve }) }
      onTheirWay.set(reportId, sent)
      return (outcome) => {
        if (onTheirWay.get(reportId) === sent) onTheirWay.delete(reportId)
        const written = since === cleared ? kept.get(reportId) : undefined
        if (!outcome.sent && since === cleared && !written) {
          kept.set(reportId, { draft, ...(outcome.problem !== undefined && { problem: outcome.problem }), release: unsentWork.hold() })
        }
        // What was written while it was sent is its own entry, which starts as a note for the
        // admins alone, as the composer makes it where it is there to: not as public for the
        // entry before it having been.
        if (outcome.sent && written && written.draft.visibility !== 'admins') {
          kept.set(reportId, { ...written, draft: { ...written.draft, visibility: 'admins' } })
        }
        release()
        settle(outcome)
      }
    },
    clear: () => {
      for (const { release } of kept.values()) release()
      kept.clear()
      onTheirWay.clear()
      cleared++
    },
  }
}
