import { useEffect, useId, useRef, useState } from 'react'
import { Button } from '@cloudflare/kumo'
import { CaretUp } from '@phosphor-icons/react'
import type { RpcStub } from 'capnweb'
import type { ActionLogEntry, Overseer } from '@gadgets/workshop-shared/api'
import { entryFields } from '../../components/ActionFields'
import { IncompleteDescriptionNotice, isDescriptionIncomplete } from '../../components/IncompleteDescriptionNotice'
import GadgetUI, { type GadgetUIFocus, type GadgetUiSource } from '../../GadgetUI'
import { useActions } from '../../useActions'
import { useResolveAction } from '../../useResolveAction'
import { awaitsSave, branchChatId, canApproveAlone, unsavedConnections } from '../approvals/pendingChangeGroups'
import { ChangeFields, ChangeProse } from './ChangeDetail'
import { itemOf, previewOf, type ConnectionPreview } from './connectionPreview'
import { useNewActionEntries } from './useNewActionEntries'

// Long enough to fold a burst of queued edits into one redraw.
const REFRESH_DEBOUNCE_MS = 300

type ConnectionPreviewPaneProps = {
  overseer: RpcStub<Overseer>
  preview: ConnectionPreview
  /**
   * The chat the pane is shown beside, or null for none: the changes waiting here are that chat's
   * and those no chat made. While it is `forked`, the frame reads on its branch, which shows them.
   */
  chat: { id: number, forked: boolean } | null
  /** Where the frame is sent as it starts, and what hears where the reader goes (`usePreviewFocus`). */
  focus: GadgetUIFocus
  /**
   * The pane is closing, which narrows the frame to nothing: the spots it then reports are none
   * its reader went to, and are not passed on. A pane closed before it had opened starts no frame.
   */
  closing?: boolean
  /**
   * The pane is still opening. Its frame starts once it has, and is not closing: one drawn as the
   * pane widens may rest on another spot than the one it is sent to, and report that one.
   */
  opening?: boolean
  /** A restricted workspace reviews in the chat, where the approval notices are. */
  restricted: boolean
  /** The connection's resource was created, so the connection now reads that one: the preview of it. */
  onCreated: (preview: ConnectionPreview) => void
}

/**
 * A connection drawn in the gadget UI frame as a gadget is, with its session as the frame's
 * `gadget` stub. One item of it is drawn by the same code, which the frame's host sends to the
 * item. The frame only reads; applying and discarding are drawn here, outside it, and take every
 * change the chat has waiting on the connection: a connection applies its changes in order.
 */
export const ConnectionPreviewPane = (
  { overseer, preview, chat, focus, closing, opening, restricted, onCreated }: ConnectionPreviewPaneProps,
) => {
  const { gatekeeperId, item } = preview

  // Wrapped, since a stub is callable and useState would call it for the state.
  const [source, setSource] = useState<{ gadget: GadgetUiSource, opened: number } | null>(null)
  const opened = useRef(0)
  useEffect(() => {
    const client = overseer.getGatekeeperById(gatekeeperId)
    let current = true
    const show = () => {
      if (current) setSource({ gadget: client, opened: ++opened.current })
    }
    // An item's frame starts again on a new client (below), with only so long to load: so not
    // before that client answers, which after a reconnect is once the workspace is open again.
    // The frame it has stays until then; one that could not be reached says so in the frame.
    if (item === undefined || !opened.current) show()
    else void Promise.resolve(client).then(show, show)
    return () => {
      current = false
      client[Symbol.dispose]()
    }
  }, [overseer, gatekeeperId, item])

  // A frame starts once its pane has opened and is not closing, and one started stays as the pane
  // narrows. A pane opened again as it closes waits again.
  const [started, setStarted] = useState(false)
  if (opening && started) setStarted(false)
  if (!opening && !closing && !started) setStarted(true)

  // What is drawn here: the connection's changes, or those of the one item.
  const drawn = (entry: ActionLogEntry): entry is Extract<ActionLogEntry, { type: 'action' }> =>
    entry.type === 'action' && entry.gatekeeperId === gatekeeperId && itemOf(entry)?.anchor === item

  // A change to the connection itself that, once approved, may leave an item out of its pane's
  // reach, as a move of it does: its next read says so.
  const displaces = (entry: ActionLogEntry) => item !== undefined && entry.type === 'action' &&
    entry.gatekeeperId === gatekeeperId && !itemOf(entry) && entry.state === 'approved'

  const [refreshSignal, setRefreshSignal] = useState(0)
  const refreshTimer = useRef<number | undefined>(undefined)
  const refresh = () => {
    window.clearTimeout(refreshTimer.current)
    refreshTimer.current = window.setTimeout(() => setRefreshSignal(n => n + 1), REFRESH_DEBOUNCE_MS)
  }
  // Entries from before the pane opened are skipped: its first read already shows them.
  useNewActionEntries(overseer, entry => {
    // Actions only: the preview's own reads are logged on this connection as observations, so
    // refreshing on those would never stop.
    if (drawn(entry)) {
      // Creating the resource restarts its connection on the real one, which ends this pane's
      // session: the pane is opened anew on what was created.
      if (entry.creation && entry.state === 'approved') return onCreated(previewOf(gatekeeperId, entry, preview))
      // Discarded, it is gone with its connection, and this pane with them: nothing is read again.
      if (entry.creation && entry.state === 'rejected') return
    } else if (!displaces(entry)) return
    refresh()
  })
  useEffect(() => () => window.clearTimeout(refreshTimer.current), [])

  const { pending, status } = useActions(overseer)
  // What the buttons take: the chat's changes to the connection and those no chat made, oldest
  // first, the order the connection applies them in. Those no chat made are listed whether or not
  // the chat has a change there, so one that an Apply left behind is still offered. Of a
  // connection that reaches several items, that is more than the frame draws, which the count says.
  const unsaved = unsavedConnections(pending)
  const changes = pending.filter(
    (entry): entry is Extract<ActionLogEntry, { type: 'action' }> =>
      entry.type === 'action' && entry.gatekeeperId === gatekeeperId && !awaitsSave(entry, unsaved) &&
      (branchChatId(entry) === undefined || branchChatId(entry) === chat?.id))
  // The card describes the oldest the frame draws.
  const next = changes.find(drawn)
  const several = changes.length > 1
  const elsewhere = changes.some(entry => !drawn(entry))
  // A resource yet to be saved: saving it applies what was accepted on it, and discarding it
  // discards the rest. It is saved from here only once its chat has accepted it.
  const creation = changes.find(entry => entry.creation)
  const appliable = creation
    ? canApproveAlone(creation, unsaved)
    : changes.every(entry => entry.applyError?.retryable !== false)

  // The change whose card is opened, so the next one starts closed.
  const [detailed, setDetailed] = useState<number>()
  const open = next !== undefined && detailed === next.id

  const detailId = useId()
  const [processing, setProcessing] = useState<Set<number>>(() => new Set())
  const { resolveAction, creationAccountModal } = useResolveAction(overseer, setProcessing)
  const busy = changes.some(entry => processing.has(entry.id))
  // Approving the chat's newest applies those before it first, what no chat made among them;
  // approving one no chat made would leave the chat's waiting. Each is discarded alone, the newest
  // first, so none is discarded from under one built on it. A change the connection refuses
  // enters no log, though the refusal may leave it stale: the frame reads again either way.
  const newest = changes.findLast(entry => branchChatId(entry) !== undefined) ?? changes.at(-1)!
  const apply = () => void resolveAction(creation ?? newest, 'approve').then(refresh)
  const discard = async () => {
    for (const entry of creation ? [creation] : changes.toReversed()) await resolveAction(entry, 'deny')
    refresh()
  }
  // Older changes may be yet to arrive, and the buttons take them all.
  const listed = status === 'ready'

  return (
    <div className="relative flex h-full flex-col">
      <div className="min-h-0 flex-1">
        {source && started && (
          // An item's frame reads through a session it opened from this one, which a new connection
          // to the Workshop leaves dead: it starts again, at the spot its reader was left at.
          <GadgetUI
            key={item === undefined ? undefined : source.opened}
            gadget={source.gadget}
            // A session keeps the branch it opened on, so the frame starts again as the chat forks.
            chatId={chat?.forked ? chat.id : undefined}
            height="100%"
            refreshSignal={refreshSignal}
            focus={closing ? { ...focus, onFocusChange: () => {} } : focus}
          />
        )}
      </div>
      {next?.type === 'action' && (
        // Over the foot of the frame, which draws the change: closed, the card is two lines and its
        // buttons. Opened, it shows everything the action sends, not only what the frame draws: a
        // comment's text is in no document.
        <section
          aria-label="Changes waiting"
          className="absolute inset-x-4 bottom-4 mx-auto flex max-h-[50%] max-w-[640px] flex-col overflow-hidden rounded-2xl border border-kumo-line bg-kumo-base shadow-xl"
        >
          <div id={detailId} className="min-h-0 overflow-y-auto px-4 pt-3.5 pb-3">
            <p className="m-0 truncate text-[13.5px] font-semibold leading-5 tracking-[-0.15px] text-kumo-default">
              {next.description.title}
            </p>
            {open ? next.description.description.split(/\n{2,}/).map((paragraph, n) => (
              <p key={n} className="m-0 mt-1 whitespace-pre-wrap text-[12px] leading-[19px] text-kumo-subtle">
                <ChangeProse text={paragraph} />
              </p>
            )) : (
              <p className="m-0 mt-0.5 truncate text-[12px] leading-[18px] text-kumo-subtle">
                <ChangeProse text={next.description.description} />
              </p>
            )}
            {open && <ChangeFields fields={entryFields(next)} />}
            {isDescriptionIncomplete(next) && <IncompleteDescriptionNotice className="mt-2" />}
          </div>
          <div className="flex items-center gap-2 border-t border-kumo-line/70 bg-kumo-elevated px-4 py-2">
            <span className="flex min-w-0 items-center gap-1.5 text-[12px] text-kumo-subtle" role="status">
              <span className="h-1.5 w-1.5 flex-shrink-0 rounded-full bg-kumo-brand" aria-hidden="true" />
              <span className="truncate">
                {!several ? '1 change waiting'
                  : `${changes.length} changes waiting${elsewhere ? ' on this connection' : ''}`}
              </span>
            </span>
            <Button
              variant="ghost"
              size="xs"
              aria-expanded={open}
              aria-controls={detailId}
              className="mr-auto"
              icon={<CaretUp size={11} weight="bold" className={`transition-transform duration-150 ${open ? 'rotate-180' : ''}`} />}
              onClick={() => setDetailed(open ? undefined : next.id)}
            >
              {open ? 'Less detail' : 'More detail'}
            </Button>
            {restricted ? (
              <span className="text-[12px] text-kumo-subtle">Review in the chat</span>
            ) : creation && !appliable ? (
              <span className="text-[12px] text-kumo-subtle">Accept in the chat</span>
            ) : (
              <>
                <Button
                  variant="ghost"
                  size="sm"
                  disabled={busy || !listed}
                  onClick={() => void discard()}
                >
                  {several ? 'Discard all' : 'Discard'}
                </Button>
                <Button
                  variant="primary"
                  size="sm"
                  loading={busy}
                  disabled={!listed || !appliable}
                  onClick={apply}
                >
                  {several ? 'Apply all' : 'Apply'}
                </Button>
              </>
            )}
          </div>
        </section>
      )}
      {creationAccountModal}
    </div>
  )
}
