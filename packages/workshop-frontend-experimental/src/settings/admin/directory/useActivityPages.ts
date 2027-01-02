import { useState } from 'react'
import type { ActionHistoryPage, ActionLogEntry } from '@gadgets/workshop-shared/api'
import { useConnectionNotice } from '@/rpc/ConnectionNoticeContext'
import { viewFailureOf, type ViewFailure } from './directoryText'
import type { WorkspaceView } from './useInspection'
import { useViewRead, type ViewRead } from './useViewRead'

/** A workspace's activity as far as it has been read, newest first, and the way to read further back. */
export type ActivityPages = {
  /** The first page, whose states are the listing's until it answers. */
  first: ViewRead<ActionHistoryPage>
  /** Every entry read so far. */
  entries: ActionLogEntry[]
  /** There is an older page. */
  more: boolean
  loadingOlder: boolean
  /** Why the older page could not be read. */
  olderFailure?: ViewFailure
  loadOlder: () => void
}

/**
 * A workspace's activity through a view of it: the first page once it is `wanted`, as any read
 * of a view is made (`useViewRead`), and an older page each time one is asked for, each of them
 * a record in the audit log. The older pages follow the first they were read after, so another
 * first page, as a view opened again reads, starts them over.
 */
export const useActivityPages = (view: WorkspaceView | undefined, wanted: boolean): ActivityPages => {
  const notice = useConnectionNotice()
  const first = useViewRead(view, (opened) => opened.listActions(), wanted)
  const [older, setOlder] = useState<{ after: ActionHistoryPage; entries: ActionLogEntry[]; nextBeforeId?: number; loading: boolean; failure?: ViewFailure }>()

  const page = first.answer
  const read = page !== undefined && older?.after === page ? older : undefined
  const nextBeforeId = read ? read.nextBeforeId : page?.nextBeforeId

  const loadOlder = async () => {
    if (!view || !page || nextBeforeId === undefined || read?.loading || notice?.blocked()) return
    const entries = read?.entries ?? []
    setOlder({ after: page, entries, nextBeforeId, loading: true })
    try {
      const next = await view.listActions({ beforeId: nextBeforeId })
      setOlder({ after: page, entries: [...entries, ...next.entries], nextBeforeId: next.nextBeforeId, loading: false })
    } catch (error) {
      setOlder({ after: page, entries, nextBeforeId, loading: false, failure: viewFailureOf(error) })
    }
  }

  return {
    first,
    entries: page ? [...page.entries, ...(read?.entries ?? [])] : [],
    more: nextBeforeId !== undefined,
    loadingOlder: read?.loading === true,
    olderFailure: read?.failure,
    loadOlder: () => void loadOlder(),
  }
}
