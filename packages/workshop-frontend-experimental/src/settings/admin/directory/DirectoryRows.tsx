import { useEffect, useRef, type ReactNode, type RefObject } from 'react'
import { Button, ListGroup } from '@gadgets/ui'
import { useLoadMoreFocus } from '@/hooks/useLoadMoreFocus'
import type { DirectoryPages } from './useDirectoryPages'

export type DirectoryRowsProps<Row> = {
  pages: DirectoryPages<Row>
  /** What holds the rows, which takes focus where no row can. Each row is marked `data-target`. */
  listing: RefObject<HTMLDivElement | null>
  /** The listing by name, for whoever cannot see it: "People". */
  label: string
  /** What is listed, as its states say it: "the people". */
  what: string
  /** What is said with nothing listed: where a search found nothing, and where there is nothing to find. */
  none: { matching: string; listed: string }
  /** The listing is narrowed by a search. */
  searching: boolean
  children: (row: Row) => ReactNode
}

/**
 * One listing of the directory as far as it has been read: its rows on one surface, dimmed while
 * another search is on its way, with Load more while there is more; or that it is loading, why it
 * could not be read, or that it lists nothing. Focus is kept in the listing as its buttons go.
 */
export const DirectoryRows = <Row,>({ pages, listing, label, what, none, searching, children }: DirectoryRowsProps<Row>) => {
  const { rows, busy, failed, more, loadingMore, moreProblem, loadMore, retry } = pages
  const pressedLoadMore = useLoadMoreFocus(listing, '[data-target]', loadingMore)

  // Try again goes while the listing is read again, which leaves focus on nothing: once it
  // answers, focus goes to the listing, or back to Try again if it failed once more, unless it
  // was taken elsewhere meanwhile.
  const retried = useRef(false)
  const tryAgain = useRef<HTMLButtonElement>(null)
  useEffect(() => {
    if (!retried.current || busy) return
    retried.current = false
    if (document.activeElement !== null && document.activeElement !== document.body) return
    ;(failed !== undefined ? tryAgain.current : listing.current)?.focus()
  }, [busy, failed, listing])

  return (
    <div ref={listing} tabIndex={-1} aria-busy={busy} className="flex flex-col gap-3 outline-none">
      {rows === undefined && failed === undefined && <p role="status" className="appears-late px-5 text-base text-kumo-subtle">Loading {what}…</p>}
      {failed !== undefined && (
        <p role="alert" className="flex flex-wrap items-center gap-3 px-5 text-base text-kumo-danger">
          Couldn’t load {what}: {failed}
          <Button
            ref={tryAgain}
            variant="ghost"
            onClick={() => {
              retried.current = true
              retry()
            }}
          >
            Try again
          </Button>
        </p>
      )}
      {rows?.length === 0 && <p className="px-5 text-base text-kumo-subtle">{searching ? none.matching : none.listed}</p>}
      {rows !== undefined && rows.length > 0 && (
        <div className={busy ? 'opacity-60' : undefined}>
          <ListGroup label={label}>{rows.map(children)}</ListGroup>
        </div>
      )}
      {moreProblem && <p role="alert" className="px-5 text-sm text-kumo-danger">Couldn’t load more: {moreProblem}</p>}
      {more && (
        <div className="px-5">
          <Button
            disabled={loadingMore}
            onClick={() => {
              pressedLoadMore()
              loadMore()
            }}
          >
            {loadingMore ? 'Loading…' : 'Load more'}
          </Button>
        </div>
      )}
    </div>
  )
}
