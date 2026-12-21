import { useEffect, useRef } from 'react'
import type { ActionLogEntry, AiChatMetadata } from '@gadgets/workshop-shared/api'
import { cn } from '@cloudflare/kumo/utils'
import { Banner, Button, ListGroup, formatActivity } from '@gadgets/ui'
import { activityStatus, activityTime, activityTitle, outcomeOf, type ActivityOutcome } from '@/workspaces/activity/activityEntries'
import { activityFacts } from './directoryText'
import { Facts } from './Facts'
import type { ActivityPages } from './useActivityPages'
import { ViewAnswer } from './ViewAnswer'

const OUTCOME_LOOKS: Record<ActivityOutcome, string> = {
  waiting: 'text-kumo-warning',
  approved: 'text-kumo-subtle',
  auto: 'text-kumo-subtle',
  denied: 'text-kumo-danger',
  read: 'text-kumo-subtle',
  automation: 'text-kumo-subtle',
}

const EntryRow = ({ entry, chatTitle }: { entry: ActionLogEntry; chatTitle: string | undefined }) => {
  const title = activityTitle(entry)
  const at = activityTime(entry)
  return (
    // Takes focus as the first of an older page, which has nothing in it to press.
    <li data-entry={entry.id} tabIndex={-1} className="flex flex-col gap-1 rounded-2xl px-4 py-3 text-base outline-none focus-visible:bg-kumo-contrast/5">
      <span className="flex items-baseline gap-3">
        <span className="min-w-0 flex-1 truncate font-medium text-kumo-default">{title}</span>
        <span className={cn('shrink-0 text-sm', OUTCOME_LOOKS[outcomeOf(entry)])}>{activityStatus(entry)}</span>
      </span>
      <Facts facts={activityFacts(entry, title, chatTitle)}>
        <time dateTime={at.toISOString()} title={at.toLocaleString()}>{formatActivity(at)}</time>
      </Facts>
    </li>
  )
}

export type WorkspaceActivityProps = {
  activity: ActivityPages
  /** The workspace's chats, where they have been read, which name the chat an entry came from. */
  chats: AiChatMetadata[] | undefined
  /** Opens the view again, for a page the deployment refused. */
  onReopen: () => void
}

/**
 * A workspace's activity as an admin reads it, newest first, a page at a time: what each entry
 * was, by its title, which the Metadata level keeps, what it reached, where it came from, how it
 * stands and when it last changed. Never what it did or read, which that level withholds.
 */
export const WorkspaceActivity = ({ activity, chats, onReopen }: WorkspaceActivityProps) => {
  const { first, entries, more, loadingOlder, olderFailure, loadOlder } = activity
  const list = useRef<HTMLUListElement>(null)
  // Load older is disabled while its page loads, and goes with the last page, which leaves focus
  // on nothing: the first entry the page added takes it, unless it has gone elsewhere.
  const pressed = useRef<{ button: Element | null; count: number }>(undefined)
  useEffect(() => {
    if (loadingOlder || pressed.current === undefined) return
    const { button, count } = pressed.current
    pressed.current = undefined
    const focused = document.activeElement
    if (focused !== null && focused !== document.body && focused !== button) return
    list.current?.querySelectorAll<HTMLElement>('[data-entry]')[count]?.focus()
  }, [loadingOlder])

  return (
    <ViewAnswer read={first} what="the activity" onReopen={onReopen}>
      {() => entries.length === 0
        ? <p className="px-5 text-base text-kumo-subtle">Nothing has been asked for, read or set up in this workspace.</p>
        : (
            <>
              <ListGroup label="Activity">
                <ul ref={list} className="flex flex-col">
                  {entries.map((entry) => <EntryRow key={entry.id} entry={entry} chatTitle={chats?.find(({ id }) => id === entry.chatId)?.title} />)}
                </ul>
              </ListGroup>
              {olderFailure?.refused && <Banner tone="warning" title={olderFailure.message} action={{ label: 'Open again', onSelect: onReopen }} />}
              {olderFailure && !olderFailure.refused && <p role="alert" className="px-5 text-sm text-kumo-danger">Couldn’t load older activity: {olderFailure.message}</p>}
              {more && (
                <div className="px-5">
                  <Button
                    disabled={loadingOlder}
                    onClick={() => {
                      pressed.current = { button: document.activeElement, count: entries.length }
                      loadOlder()
                    }}
                  >
                    {loadingOlder ? 'Loading…' : 'Load older'}
                  </Button>
                </div>
              )}
            </>
          )}
    </ViewAnswer>
  )
}
