import { useEffect, useEffectEvent, useRef, useState } from 'react'
import { flushSync } from 'react-dom'
import type {
  AdminAccessGrant,
  FeedbackReportEntry,
  OwnFeedbackReport,
  OwnFeedbackReportPage,
} from '@gadgets/workshop-shared/api'
import { useApi, type ApiSession } from '@/rpc/ApiContext'
import { useFeedbackReportCount } from './FeedbackReportsContext'

type Api = ApiSession['api']

const messageOf = (error: unknown) => (error instanceof Error ? error.message : String(error))
const feedbackFailure = (error: unknown, what: string) => `${what}: ${messageOf(error)}`

/** A feedback report with its public thread, as its reporter reads one. */
export type OpenedFeedbackReport = OwnFeedbackReport & { entries: FeedbackReportEntry[] }

// Each of these is kept with the session it was read over (and the report it is of), and writes
// to it take effect only while that is still the session. After a reconnect, which the app takes
// to sign in as the same account, what was shown stays up until the new session's reads replace it;
// nothing is read while the connection is being made again.
type Pages = { api: Api } & ({ reports: OwnFeedbackReport[]; nextCursor?: string } | { problem: string })
type Opened = { api: Api; id: string } & ({ report: OpenedFeedbackReport } | { problem: string })

const withReport = (
  pages: Pages | undefined, id: string, change: (report: OwnFeedbackReport) => OwnFeedbackReport,
): Pages | undefined => pages === undefined || !('reports' in pages) ? pages : {
  ...pages,
  reports: pages.reports.map((report) => report.id === id ? change(report) : report),
}

// The first page as it is read again, over the pages already loaded: its reports come first, and
// the rows it does not hold stay after them. A report is only ever added at the newest end, so
// what was loaded past the first page still follows it, and so does the cursor.
const withFirstPage = (pages: Pages | undefined, api: Api, page: OwnFeedbackReportPage): Pages =>
  pages?.api === api && 'reports' in pages ? {
    ...pages,
    reports: [
      ...page.reports,
      ...pages.reports.filter((report) => !page.reports.some((other) => other.id === report.id)),
    ],
  } : { api, ...page }

// A report with the replies its reporter sent from this page (`sent`). A read and a reply's answer
// arrive in either order: a reply the report does not hold yet is added, with the status the last
// one left, and one it holds already changes nothing, so a reply is shown once.
const withReplies = (report: OpenedFeedbackReport, sent: FeedbackReportEntry[]): OpenedFeedbackReport => {
  const missing = sent.filter((entry) => !report.entries.some((other) => other.id === entry.id))
  if (missing.length === 0) return report
  const status = missing.findLast((entry) => entry.status !== undefined)?.status ?? report.status
  return { ...report, status, entries: [...report.entries, ...missing] }
}

const readAccountGrant = async (api: Api): Promise<{ grant: AdminAccessGrant | null } | undefined> => {
  try {
    return { grant: await api.getAccountAdminGrant() }
  } catch {
    // Read again with the next change; the grant shown stays meanwhile.
    return undefined
  }
}

/**
 * What the Feedback page reads and writes: the caller's feedback reports a page at a time, the
 * report that is open with its thread, and the account-wide grant.
 *
 * Opening a report reads it, shows it, marks it seen and then reads it once more. The mark covers
 * everything the report holds when it arrives, which can be more than the first read returned, so
 * the second read is what shows a reply that landed in between. It is sent only once the mark has
 * answered: two calls are not ordered in the store until the first has. The second read marks
 * nothing, and if it fails what the first one showed stays.
 *
 * Nothing is pushed to the page. The first page is read again each time the count of reports with
 * a new reply has been read, whether or not the count changed: a report filed while the page is open
 * leaves it as it was, and so does a change of status. The open report is opened again when that
 * read says a reply arrived after it was marked seen, or when its reader asks; an open report the
 * first page does not hold is read on its own to tell.
 */
export const useMyFeedback = (reportId: string | undefined) => {
  const { api: authenticatedApi, reconnecting } = useApi()
  const { reads: countRead, refresh: refreshCount } = useFeedbackReportCount()
  const [pages, setPages] = useState<Pages>()
  const [attempt, setAttempt] = useState(0)
  const [more, setMore] = useState<{ loading: boolean; problem: string | null }>({ loading: false, problem: null })
  const [opened, setOpened] = useState<Opened>()
  // Counts the times the open report was opened again.
  const [opening, setOpening] = useState(0)
  // The replies sent from this page, by report.
  const sent = useRef(new Map<string, FeedbackReportEntry[]>())
  const [account, setAccount] = useState<{ grant: AdminAccessGrant | null }>()
  // Counts the reads of the account-wide grant begun, so that only the latest one's answer is
  // shown: one begun before End access cannot put back the grant it ended.
  const grantReads = useRef(0)

  const open = opened?.id === reportId ? opened : undefined

  // Whether the open report is known to have been marked seen: as its row says, else as it was
  // last read.
  const openSeen = () => {
    const listed = pages !== undefined && 'reports' in pages
      ? pages.reports.find((report) => report.id === reportId)
      : undefined
    return (listed?.unseen ?? (open !== undefined && 'report' in open ? open.report.unseen : undefined)) === false
  }

  // The open report was marked seen, and holds a reply again: it is opened again, which shows the
  // reply and marks it.
  const onOpenRead = useEffectEvent((api: Api, id: string, read: OwnFeedbackReport) => {
    if (api === authenticatedApi && id === reportId && read.unseen && openSeen()) {
      setOpening((value) => value + 1)
    }
  })

  const onFirstPage = useEffectEvent((page: OwnFeedbackReportPage) => {
    const onPage = page.reports.find((report) => report.id === reportId)
    if (onPage !== undefined) {
      onOpenRead(authenticatedApi, onPage.id, onPage)
    } else if (reportId !== undefined && openSeen()) {
      // Off the first page, the open report is read on its own.
      const [api, id] = [authenticatedApi, reportId]
      // A failed read leaves the report as it was shown: the next read of the count tries again.
      void api.getFeedbackReport(id).then((read) => onOpenRead(api, id, read), () => {})
    }
    setPages((previous) => withFirstPage(previous, authenticatedApi, page))
  })

  useEffect(() => {
    if (reconnecting) return
    let current = true
    void authenticatedApi.listFeedbackReports().then((page) => {
      if (current) onFirstPage(page)
    }, (err: unknown) => {
      if (!current) return
      const problem = feedbackFailure(err, 'Couldn’t load your feedback reports')
      // Rows that are listed stay when reading them again fails.
      setPages((previous) => previous !== undefined && 'reports' in previous
        ? previous
        : { api: authenticatedApi, problem })
    })
    return () => { current = false }
  }, [authenticatedApi, reconnecting, attempt, countRead])

  useEffect(() => {
    if (reportId === undefined || reconnecting) return
    let current = true
    const show = (read: OpenedFeedbackReport) => {
      const report = withReplies(read, sent.current.get(reportId) ?? [])
      const { entries: _entries, ...listed } = report
      setOpened({ api: authenticatedApi, id: reportId, report })
      setPages((previous) => withReport(previous, reportId, () => listed))
    }
    void (async () => {
      let first: OpenedFeedbackReport
      try {
        first = await authenticatedApi.getFeedbackReport(reportId)
      } catch (err) {
        if (current) {
          const problem = feedbackFailure(err, 'Couldn’t load this report')
          // A report that is shown stays when opening it again fails.
          setOpened((previous) => previous?.id === reportId && 'report' in previous
            ? previous
            : { api: authenticatedApi, id: reportId, problem })
        }
        return
      }
      if (!current) return
      // Rendered before the mark is sent: a report is marked seen once its entries are on screen.
      flushSync(() => show(first))
      try {
        await authenticatedApi.markFeedbackReportSeen(reportId)
      } catch {
        // Still unseen, as its row says: the next opening marks it.
        return
      }
      // The report is seen whether or not it is still the one that is open.
      setPages((previous) => previous?.api === authenticatedApi
        ? withReport(previous, reportId, (report) => ({ ...report, unseen: false }))
        : previous)
      if (current) {
        try {
          const second = await authenticatedApi.getFeedbackReport(reportId)
          if (current) {
            show(second)
            // A reply that landed after the mark is shown and not yet marked: the report is
            // opened again, which marks it.
            if (second.unseen) setOpening((value) => value + 1)
          }
        } catch {
          // What the first read showed stays.
        }
      }
      refreshCount()
    })()
    return () => { current = false }
  }, [authenticatedApi, reconnecting, reportId, opening, refreshCount])

  // Read again with the list, as filing a report can give or renew the account-wide grant.
  useEffect(() => {
    if (reconnecting) return
    let current = true
    const mine = ++grantReads.current
    void readAccountGrant(authenticatedApi).then((read) => {
      if (current && mine === grantReads.current && read !== undefined) setAccount(read)
    })
    return () => { current = false }
  }, [authenticatedApi, reconnecting, countRead])

  return {
    /** The pages loaded, or why the first could not be; undefined while it loads. */
    list: pages,
    /** Reads the first page again, after it could not be loaded. */
    retry: () => {
      setPages(undefined)
      setAttempt((value) => value + 1)
    },
    /** Where loading the next page stands. */
    more,
    /** Appends the next page. */
    loadMore: async () => {
      if (pages?.api !== authenticatedApi || !('reports' in pages) || pages.nextCursor === undefined || more.loading) return
      setMore({ loading: true, problem: null })
      try {
        const page = await authenticatedApi.listFeedbackReports(pages.nextCursor)
        setPages((previous) => previous?.api === authenticatedApi && 'reports' in previous
          ? { api: authenticatedApi, reports: [...previous.reports, ...page.reports], nextCursor: page.nextCursor }
          : previous)
        setMore({ loading: false, problem: null })
      } catch (err) {
        setMore({ loading: false, problem: feedbackFailure(err, 'Couldn’t load more feedback reports') })
      }
    },
    /** The open report, or why it could not be read; undefined while it loads or none is open. */
    open,
    /** Opens the open report again: reads it, marks it seen and reads it once more. */
    openAgain: () => setOpening((value) => value + 1),
    /** Replies in the open report's thread, and shows the reply and the status it left. */
    reply: async (text: string) => {
      if (reportId === undefined) return
      const entry = await authenticatedApi.replyToFeedbackReport(reportId, text)
      const status = entry.status
      sent.current.set(reportId, [...sent.current.get(reportId) ?? [], entry])
      setOpened((previous) => previous?.api === authenticatedApi && previous.id === reportId && 'report' in previous
        ? { ...previous, report: withReplies(previous.report, [entry]) }
        : previous)
      if (status !== undefined) {
        setPages((previous) => withReport(previous, reportId, (report) => ({ ...report, status })))
      }
    },
    /** The account-wide grant, when the account holds one. */
    accountGrant: account?.grant ?? null,
    /**
     * Reads again what shows a grant, after one was given, renewed or ended: the account-wide
     * grant, and the open report's. Of the report only its grant is taken: entries that arrived
     * since it was opened were not marked seen, so showing them would leave them counted.
     */
    grantChanged: async () => {
      const readReportGrant = async () => {
        if (reportId === undefined) return
        try {
          const { grant } = await authenticatedApi.getFeedbackReport(reportId)
          setOpened((previous) => previous?.api === authenticatedApi && previous.id === reportId && 'report' in previous
            ? { ...previous, report: { ...previous.report, grant } }
            : previous)
        } catch {
          // The grant shown stays until the report is read again.
        }
      }
      const mine = ++grantReads.current
      const [read] = await Promise.all([readAccountGrant(authenticatedApi), readReportGrant()])
      if (read !== undefined && mine === grantReads.current) setAccount(read)
    },
  }
}
