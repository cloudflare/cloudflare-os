import { useEffect, useState } from 'react'
import { useConnectionNotice } from '@/rpc/ConnectionNoticeContext'
import { messageOf } from '../../useAttempt'
import type { AdminCapability } from '../AdminContext'

/** One page of a listing, as rows, whichever listing it is. */
export type DirectoryPage<Row> = { rows: Row[]; nextCursor?: string }

/** Reads one page of a listing narrowed to `query`, from `cursor` on. */
export type ReadDirectoryPage<Row> = (admin: AdminCapability, options: { query?: string; cursor?: string }) => PromiseLike<DirectoryPage<Row>>

/** A listing as far as it has been read, and the ways to read more of it. */
export type DirectoryPages<Row> = {
  /** The rows read so far, which stay shown until another search answers. None until the first has. */
  rows?: Row[]
  /** Another search is on its way, over what is shown. */
  busy: boolean
  /** Why the listing could not be read. */
  failed?: string
  /** There is a further page. */
  more: boolean
  loadingMore: boolean
  /** Why the further page could not be read. */
  moreProblem?: string
  loadMore: () => void
  /** Reads the listing again, after it could not be read. */
  retry: () => void
}

// What is asked for. One object for each search and each Try again, which what answers is told
// from an earlier answer by.
type Asked = { admin: AdminCapability; query: string }

type Listed<Row> = { asked: Asked } & (DirectoryPage<Row> | { failed: string })

/**
 * One listing of the deployment's directory, a page at a time, narrowed by the server to
 * `query`. It is read once it is `shown` and again for another search, of which only the latest
 * is ever shown, and not for being shown again: back from an account, it is as it was left.
 */
export const useDirectoryPages = <Row extends { id: string }>(admin: AdminCapability, read: ReadDirectoryPage<Row>, query: string, shown: boolean): DirectoryPages<Row> => {
  const notice = useConnectionNotice()
  const [asked, setAsked] = useState<Asked>()
  const [listed, setListed] = useState<Listed<Row>>()
  // Where loading a further page stands, for the search it was asked after.
  const [further, setFurther] = useState<{ asked: Asked; loading: boolean; problem?: string }>()
  if (shown && (asked?.admin !== admin || asked.query !== query)) setAsked({ admin, query })

  useEffect(() => {
    if (!asked) return
    let current = true
    read(asked.admin, { query: asked.query || undefined }).then(
      (page) => {
        if (current) setListed({ asked, ...page })
      },
      (error: unknown) => {
        if (current) setListed({ asked, failed: messageOf(error) })
      },
    )
    return () => {
      current = false
    }
  }, [asked, read])

  const busy = asked !== undefined && listed?.asked !== asked
  const list = listed && 'rows' in listed ? listed : undefined
  const more = !busy && further?.asked === asked ? further : undefined
  const loadingMore = more?.loading === true

  const loadMore = async () => {
    if (!asked || !list || busy || list.nextCursor === undefined || loadingMore || notice?.blocked()) return
    setFurther({ asked, loading: true })
    try {
      const page = await read(asked.admin, { query: asked.query || undefined, cursor: list.nextCursor })
      setListed((previous) => previous?.asked !== asked || !('rows' in previous) ? previous : {
        asked,
        rows: [...previous.rows, ...page.rows.filter((added) => !previous.rows.some((row) => row.id === added.id))],
        nextCursor: page.nextCursor,
      })
      setFurther({ asked, loading: false })
    } catch (error) {
      setFurther({ asked, loading: false, problem: messageOf(error) })
    }
  }

  return {
    rows: list?.rows,
    busy,
    failed: listed && 'failed' in listed && !busy ? listed.failed : undefined,
    more: !busy && list?.nextCursor !== undefined,
    loadingMore,
    moreProblem: more?.problem,
    loadMore: () => void loadMore(),
    retry: () => {
      if (asked && !notice?.blocked()) setAsked({ ...asked })
    },
  }
}
