import type { FeedbackReportEntry } from '@gadgets/workshop-shared/api'
import { unsentWork } from '@/hooks/unsentWork'

/** What is written and not yet sent in a feedback report's thread, and who it is for. */
export type ReportDraft = { text: string; visibility: FeedbackReportEntry['visibility'] }

/** What is written and not sent in each report's thread, by report. */
export type ReportDrafts = {
  /** The draft kept for a report, if it has one. */
  of: (reportId: string) => ReportDraft | undefined
  /** Keeps a report's draft, or drops it once nothing is written. */
  keep: (reportId: string, draft: ReportDraft) => void
  /**
   * Takes what is being sent out of a report's draft, as it is no longer one to start from, and
   * gives back the way to say what came of it: sent, it is gone, and whatever was written since
   * is left as it is; not sent, it is the draft again, unless another has been written since.
   */
  sending: (reportId: string, draft: ReportDraft) => (sent: boolean) => void
  /** Drops them all, as whatever kept them goes. */
  clear: () => void
}

/**
 * Somewhere to keep what admins write in feedback reports' threads until it is sent, for whatever
 * outlasts the Reports part to hold: a report's ways to an account, a workspace and the Audit log
 * leave that part, which takes the composer with it, and coming back finds what was written. A
 * draft that is kept is unsent work (`unsentWork`), so the page does not reload itself under it.
 */
export const createReportDrafts = (): ReportDrafts => {
  const kept = new Map<string, { draft: ReportDraft; release: () => void }>()
  const drop = (reportId: string) => {
    kept.get(reportId)?.release()
    kept.delete(reportId)
  }
  return {
    of: (reportId) => kept.get(reportId)?.draft,
    keep: (reportId, draft) => {
      if (draft.text.trim() === '') return drop(reportId)
      kept.set(reportId, { draft, release: kept.get(reportId)?.release ?? unsentWork.hold() })
    },
    sending: (reportId, draft) => {
      if (kept.get(reportId)?.draft.text.trim() === draft.text.trim()) drop(reportId)
      // Unsent until it settles, whether or not what sent it is still there.
      const release = unsentWork.hold()
      return (sent) => {
        release()
        if (sent || kept.has(reportId)) return
        kept.set(reportId, { draft, release: unsentWork.hold() })
      }
    },
    clear: () => {
      for (const { release } of kept.values()) release()
      kept.clear()
    },
  }
}
