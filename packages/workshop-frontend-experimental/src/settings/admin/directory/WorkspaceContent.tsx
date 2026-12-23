import { useCallback, useEffect, useEffectEvent, useRef, useState } from 'react'
import type { AiChatMessage } from '@gadgets/workshop-shared/api'
import { Banner, Button, SettingsCard, Tag } from '@gadgets/ui'
import { useConnectionNotice } from '@/rpc/ConnectionNoticeContext'
import type { AdminCapability } from '../AdminContext'
import { ChatTranscript } from './ChatTranscript'
import { earlierPageFrom } from './chatTranscriptText'
import { viewFailureOf, type ViewFailure } from './directoryText'
import { useInspection, type WorkspaceView } from './useInspection'

// What has been read of one chat: its messages, oldest first, and where the page before them starts.
type Read = { chatId: number; messages: AiChatMessage[]; before?: number }

export type WorkspaceContentProps = {
  admin: AdminCapability
  workspaceId: string
  /** Why the workspace was opened, which each read is recorded with. */
  reason: string
  /** The chat to read, by its id and the title it is listed by. */
  chat: { id: number; title: string }
  /**
   * The feedback report the workspace was opened from, for the view to read under the grant its
   * reporter gave, which may be one for all their workspaces that the workspace does not list.
   */
  forReport?: string
  /** Between connections: nothing is opened or read until the next is up, and what was read stays shown. */
  paused?: boolean
  /** A read was refused for want of a grant: the one the page went by to offer the chat is no longer one. */
  onGrantRequired?: () => void
  /** A read was refused because the deployment no longer lets admins read content: the level the page went by has been lowered since. */
  onLevelOff?: () => void
  /** Puts the chat away. */
  onClose: () => void
}

/**
 * One chat of a workspace as an admin reads it under a grant, beneath the list it was chosen
 * from: its latest messages, with the way to those before them. It holds a view of its own,
 * opened for content, for as long as a chat is being read, so that one open serves each chat
 * read after the first; every page read is a record in the audit log with the grant it ran
 * under. A read the workspace refuses, as when the grant has ended, says why in its place.
 */
export const WorkspaceContent = ({ admin, workspaceId, reason, chat, forReport, paused, onGrantRequired, onLevelOff, onClose }: WorkspaceContentProps) => {
  const notice = useConnectionNotice()
  // Opened for content, which a view reads only where it was asked for: the view the workspace's
  // page holds was not, so that looking at how it is set up never reads a chat. The same from
  // render to render, as a view is opened anew when how it is opened changes.
  const openForContent = useCallback((capability: AdminCapability, id: string, why: string) =>
    capability.inspectWorkspace(id, why, { access: 'content', ...(forReport !== undefined && { forFeedbackReport: forReport }) }), [forReport])
  const { view, ended, reopen } = useInspection(admin, openForContent, workspaceId, reason, paused)
  const [read, setRead] = useState<Read>()
  const [failure, setFailure] = useState<ViewFailure>()
  // Where reading the page before stands, for the read and the view it was asked after: one
  // asked of another chat, of an earlier read of this one or of a view since replaced is not
  // this read's to wait for, to show the failure of or to add to.
  const [older, setOlder] = useState<{ after: Read; view: WorkspaceView; failure?: ViewFailure }>()
  // Each asking for the latest page again is one of these.
  const [attempts, setAttempts] = useState(0)

  // Why a read failed, with whoever offered the chat told where it was for want of a grant, or
  // of the level that lets a chat be read at all.
  const failed = (error: unknown) => {
    const failure = viewFailureOf(error)
    if (failure.needsGrant) onGrantRequired?.()
    if (failure.levelOff) onLevelOff?.()
    return failure
  }
  // The reader opens under the list its chat was chosen from, which can be far from the line
  // that opened it: its heading takes focus as each chat is read, which brings it into view.
  const heading = useRef<HTMLHeadingElement>(null)
  useEffect(() => {
    heading.current?.focus()
  }, [chat.id])
  const firstFailed = useEffectEvent(failed)

  useEffect(() => {
    if (!view) return
    let current = true
    setFailure(undefined)
    view.getChat(chat.id).then(
      (page) => {
        if (current) setRead({ chatId: chat.id, messages: page.messages, before: earlierPageFrom(page) })
      },
      (error: unknown) => {
        if (current) setFailure(firstFailed(error))
      },
    )
    return () => {
      current = false
    }
  }, [view, chat.id, attempts])

  // What was read of another chat is not shown as this one's.
  const shown = read?.chatId === chat.id ? read : undefined

  const asked = shown !== undefined && older?.after === shown && older.view === view ? older : undefined
  const earlier = asked !== undefined && asked.failure === undefined
  // What is being read now, for an earlier page that fails to tell whether it is still its own.
  const reading = useRef<{ read?: Read; view?: WorkspaceView }>({})
  useEffect(() => {
    reading.current = { read: shown, view }
  })

  const readEarlier = async () => {
    if (!view || !shown || shown.before === undefined || earlier || notice?.blocked()) return
    const after = shown
    setOlder({ after, view })
    try {
      const page = await view.getChat(after.chatId, after.before)
      setRead((held) => held === after ? { chatId: after.chatId, messages: [...page.messages, ...after.messages], before: earlierPageFrom(page) } : held)
    } catch (error) {
      // One that fails after another chat is being read, or this one read afresh, changes
      // nothing: not what is shown, and not what the page goes by to offer the chats.
      if (reading.current.read !== after || reading.current.view !== view) return
      const failure = failed(error)
      setOlder((current) => current?.after === after && current.view === view ? { after, view, failure } : current)
    }
  }

  // What ends the view, or stops the chat's latest messages being read, takes the transcript's
  // place. An earlier page that could not be read is said over what has been read, which stays.
  const problem = ended ?? failure
  const unread = asked?.failure
  return (
    <SettingsCard>
      <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-2 border-b border-kumo-line py-3">
        <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1">
          <h3 ref={heading} tabIndex={-1} className="truncate font-medium text-kumo-default outline-none">{chat.title || 'Untitled chat'}</h3>
          <Tag className="border-kumo-warning text-kumo-warning">Content, recorded</Tag>
        </div>
        <Button variant="ghost" onClick={onClose}>Close</Button>
      </div>
      {problem
        ? (
            <div className="py-3">
              <Banner
                tone="warning"
                title={problem.message}
                // A view that ended is opened again whatever ended it, as its stub answers nothing
                // more: only a read that failed on a view that still works is tried again on it.
                action={ended || problem.refused ? { label: 'Open again', onSelect: reopen } : { label: 'Try again', onSelect: () => setAttempts((count) => count + 1) }}
              />
            </div>
          )
        : shown === undefined
          ? <p role="status" className="appears-late py-4 text-kumo-subtle">Reading the chat…</p>
          : (
              <>
                {unread
                  ? (
                      // Asked for again from where it failed, with the pages already read left up.
                      <p role="alert" className="flex flex-wrap items-center gap-3 py-2 text-sm text-kumo-subtle">
                        Couldn’t read the earlier messages: {unread.message}
                        <Button variant="ghost" onClick={unread.refused ? reopen : () => void readEarlier()}>{unread.refused ? 'Open again' : 'Try again'}</Button>
                      </p>
                    )
                  : shown.before !== undefined && (
                      // Its words in line with the messages under it.
                      <div className="-ml-4 py-2">
                        <Button variant="ghost" disabled={earlier} onClick={() => void readEarlier()}>{earlier ? 'Reading…' : 'Earlier messages'}</Button>
                      </div>
                    )}
                <ChatTranscript messages={shown.messages} />
              </>
            )}
    </SettingsCard>
  )
}
