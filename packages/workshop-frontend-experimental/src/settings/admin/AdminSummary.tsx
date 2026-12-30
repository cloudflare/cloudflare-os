import { createContext, useContext, useEffect, useRef, useState, type ReactNode } from 'react'
import { FEEDBACK_REPORT_STATUSES, type AdminContentRequest, type AdminSettingsView, type DeploymentUpdateStatus, type FeedbackReportStatus } from '@gadgets/workshop-shared/api'
import { useFeedbackReportsShown } from '@/feedbackReports/FeedbackReportsContext'
import { useHeldAdmin } from './AdminContext'
import type { AdminNavState } from './adminSections'
import { probeRouterTag } from './updates/probeRouterTag'

/** How many reports of each status the count of those nobody holds is taken from: one page of each. */
const UNASSIGNED_PAGE = 50

// The statuses of a report that still waits for someone: every one but closed. The listing
// narrows to one status at a time, so the reports nobody holds are counted status by status.
// Counted across all of them at once, a page could hold closed reports alone and hide an open one behind it.
const OPEN_STATUSES = FEEDBACK_REPORT_STATUSES.filter((status) => status !== 'closed')

/**
 * What the admin area knows of the deployment before any part is opened: what waits for an
 * admin, and which parts the deployment has anything for. Each is absent until it is read, and
 * stays absent where it could not be, so that nothing is said of what is not known.
 */
export type AdminSummary = {
  /** The deployment's settings, as last read here. */
  settings?: AdminSettingsView
  /** The update status, or null for a deployment the deploy flow did not install. */
  update?: DeploymentUpdateStatus | null
  /**
   * The open feedback reports no admin has taken: how many, whether there are more than were
   * counted, when the oldest was filed, and the status they share where they share one, which
   * their list can then be narrowed to.
   */
  unassigned?: { count: number; more: boolean; oldest?: Date; status?: FeedbackReportStatus }
  /** The requests to read a workspace's content that wait for a decision. */
  pending?: AdminContentRequest[]
}

/** What the summary reads, each in a call of its own. */
export type SummaryPart = keyof AdminSummary

// What a part reads too, and tells the summary of (`reading`).
type OrderedPart = 'settings' | 'update' | 'pending'

type Held = {
  summary: AdminSummary
  /** What of it could not be read when it was last asked for, which is not still on its way: an older backend lacks some of it. */
  unread: ReadonlySet<SummaryPart>
  /** Reads it all again, after a change made here: a report taken, a request decided. */
  refresh: () => void
  /**
   * Says that a read of the settings, of the update status or of the requests that wait starts
   * now, and gives back the way to tell the summary what it answers, so that the rest of the
   * admin area does not go on with what was read before, as the part that lists the requests
   * reads them more often than the summary does. An answer is taken only where nothing that started later has been
   * told: a read that answers late, as one a part made before it was left can, never puts back
   * what a later read, or a change shown since, has said. A change shown as it is made is told
   * at once, as a read that starts and answers together. A read that fails says so with
   * `failed()`, which is ordered the same: the field is unread only until a later read answers.
   */
  reading: <Field extends OrderedPart>(field: Field) => ((value: AdminSummary[Field]) => void) & { failed: () => void }
  /**
   * Lays a change a part made to the settings over what the summary holds of them, by the
   * fields it changed alone: the rest of what that part shows may be older than what the summary
   * has, and is not told. Those fields count as told now, so a read that started before the
   * change does not put them back, while what it answers of every other field is still taken:
   * it may hold what another part saved meanwhile. Where the summary holds no settings yet there
   * is nothing to lay it over, and the read on its way brings them.
   */
  changed: (fields: Partial<AdminSettingsView>) => void
}

// The same from render to render, as what reads the settings reads them again for another.
const ignore = () => {}
const ignoring = () => Object.assign(() => {}, { failed: ignore })
const NONE: ReadonlySet<SummaryPart> = new Set()

const AdminSummaryContext = createContext<Held>({ summary: {}, unread: NONE, refresh: ignore, reading: ignoring, changed: ignore })

/**
 * Reads the summary over the admin capability above it, once that is there and while its
 * connection is up, and again on `refresh`. Each read is its own call, so that one the deployment refuses (an older backend, a
 * deployment that takes no reports) leaves the others standing.
 */
export const AdminSummaryProvider = ({ children }: { children: ReactNode }) => {
  // The capability while its connection is up. Nothing is read over a lost one, which could
  // only fail, and would say that what had been read could not be: the next connection's reads
  // it all again, which is what a `refresh` asked for meanwhile comes to as well.
  const held = useHeldAdmin()
  const admin = held?.live ? held.admin : null
  const reportsShown = useFeedbackReportsShown()
  const [summary, setSummary] = useState<AdminSummary>({})
  const [unread, setUnread] = useState(NONE)
  const [reads, setReads] = useState(0)
  // The order the reads of the settings, the update status and the requests that wait start in,
  // here and in the parts, and which of them each was last told by: one that started before
  // that is the older.
  const order = useRef({ started: 0, settings: 0, update: 0, pending: 0 })
  // Whether the summary holds the settings yet, for a change to be laid over, and when each
  // setting a part changed was last changed, in the same order: a read that started before then
  // answers with that setting as it was, and with the rest as they are.
  const settingsHeld = useRef(false)
  const changedAt = useRef(new Map<string, number>())
  const [reading] = useState(() => <Field extends OrderedPart>(field: Field) => {
    const started = ++order.current.started
    const read = (told: boolean) => setUnread((held) => (held.has(field) === !told ? held : told ? new Set([...held].filter((part) => part !== field)) : new Set(held).add(field)))
    const tell = (value: AdminSummary[Field]) => {
      if (started < order.current[field]) return
      order.current[field] = started
      // Whatever failed to read it before, it is read now.
      read(true)
      if (field !== 'settings') return setSummary((held) => ({ ...held, [field]: value }))
      settingsHeld.current = true
      // The field is the settings, which the type of what any field answers does not say.
      const settings = value as AdminSettingsView
      const since = [...changedAt.current].filter(([, at]) => at > started).map(([setting]) => setting)
      setSummary((held) => ({
        ...held,
        settings: held.settings ? { ...settings, ...Object.fromEntries(since.map((setting) => [setting, (held.settings as Record<string, unknown>)[setting]])) } : settings,
      }))
    }
    // A read that failed leaves the field unread, unless one that started later has answered.
    return Object.assign(tell, { failed: () => { if (started >= order.current[field]) read(false) } })
  })
  const [changed] = useState(() => (fields: Partial<AdminSettingsView>) => {
    if (!settingsHeld.current) return
    const at = ++order.current.started
    for (const setting of Object.keys(fields)) changedAt.current.set(setting, at)
    setSummary((held) => (held.settings ? { ...held, settings: { ...held.settings, ...fields } } : held))
  })

  useEffect(() => {
    if (!admin) return
    let current = true
    const keep = (part: AdminSummary) => {
      if (current) setSummary((held) => ({ ...held, ...part }))
    }
    // Asked afresh, nothing is known yet to be unreadable; what fails is, until it is asked again.
    setUnread(NONE)
    const failed = (part: SummaryPart) => () => {
      if (current) setUnread((held) => new Set(held).add(part))
    }
    const settingsRead = reading('settings')
    const updateRead = reading('update')
    const pendingRead = reading('pending')
    admin.getSettings().then((settings) => {
      if (current) settingsRead(settings)
    }, () => {
      if (current) settingsRead.failed()
    })
    probeRouterTag().then(() => admin.getUpdateStatus()).then((update) => {
      if (current) updateRead(update)
    }, () => {
      if (current) updateRead.failed()
    })
    admin.listContentAccessRequests({ pending: true }).then((requests) => {
      if (current) pendingRead(requests.filter(({ state }) => state === 'pending'))
    }, () => {
      if (current) pendingRead.failed()
    })
    if (reportsShown) {
      Promise.all(OPEN_STATUSES.map((status) => admin.listFeedbackReports({ unassigned: true, status, limit: UNASSIGNED_PAGE }))).then((pages) => {
        const open = pages.flatMap(({ reports }) => reports)
        keep({
          unassigned: {
            count: open.length,
            more: pages.some(({ nextCursor }) => nextCursor !== undefined),
            oldest: open.reduce<Date | undefined>((oldest, { filedAt }) => (oldest && oldest <= filedAt ? oldest : filedAt), undefined),
            ...(open[0] && open.every(({ status }) => status === open[0]!.status) && { status: open[0].status }),
          },
        })
      }, failed('unassigned'))
    }
    return () => {
      current = false
    }
  }, [admin, reads, reportsShown, reading])

  const [refresh] = useState(() => () => setReads((count) => count + 1))
  return <AdminSummaryContext value={{ summary, unread, refresh, reading, changed }}>{children}</AdminSummaryContext>
}

/** A summary of its own for what is beneath, such as the gallery's, in place of what the server says. */
export const AdminSummaryPreview = ({ summary, children }: { summary: AdminSummary; children: ReactNode }) =>
  <AdminSummaryContext value={{ summary, unread: NONE, refresh: ignore, reading: ignoring, changed: ignore }}>{children}</AdminSummaryContext>

/** The admin area's summary and the way to read it again. Empty outside the admin area. */
export const useAdminSummary = (): Held => useContext(AdminSummaryContext)

/** What the ways to the parts say of them, from the summary (`adminNavGroups`). */
export const adminNavState = ({ settings, update, unassigned, pending }: AdminSummary, reports: boolean): AdminNavState => ({
  reports,
  gatewayModels: settings && settings.gatewayModels !== undefined,
  updates: update === undefined ? undefined : update !== null,
  unassignedReports: reports ? unassigned?.count : undefined,
  pendingRequests: pending?.length,
  updateAvailable: update?.updateAvailable,
})
