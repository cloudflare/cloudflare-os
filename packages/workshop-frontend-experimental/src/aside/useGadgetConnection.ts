import { useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore } from 'react'
import { useApi } from '@/rpc/ApiContext'
import { useConnectionNotice } from '@/rpc/ConnectionNoticeContext'
import { useAccessWaiting } from '@/connections/ObserverAccessProvider'
import { useWorkspaces } from '@/workspaces/WorkspacesContext'
import type { AsideOutput } from './asideItems'
import { capturedLogs, CapturedLogs } from '@/chat/capturedLogs'
import { findAgentChat } from './agentChat'
import { overseerFor } from './gadgetLink'
import { GadgetConnection, type GadgetSnapshot } from './GadgetConnection'

const NOTHING: GadgetSnapshot = { ui: { status: 'loading' }, people: [] }
const noSubscription = () => () => {}
const nothing = () => NOTHING

export type GadgetConnectionHandlers = {
  /** Escape was pressed in the gadget's page. */
  onEscape: () => void
  /** The pointer moved over the gadget's page, to `y` pixels below its top. */
  onPointerAt?: (y: number) => void
  /** Whether the gadget is what the viewer sees now, rather than hidden behind its code or settings. */
  shown?: () => boolean
  /** Goes to the chat of one of its agents' runs, which its page asked to show (`GadgetHost.openAgentChat`). */
  onOpenAgentChat?: (run: { workspaceId: string; workpieceId: number; chatId: number }) => void
}

/**
 * The gadget an output is, live, while it is the one shown; nothing for an output that is not a
 * gadget. Showing another connects to that one instead. Shown with another chat, or none, the
 * same gadget stays connected, its page as it is where that shows it the same (`showWith`). A new API, from a new connection, connects
 * to it again, keeping the page shown until the new one is loaded. The handlers are those it was
 * first given for the gadget, so they must not need to change. Its page may show the chat of a
 * run it started, for whoever builds in its workspace, while it is `shown` both when it asks and
 * once the run is found. An output come to by its link alone (`urlId`) is opened through that
 * link (`openGadget`), never its whole workspace.
 */
export const useGadgetConnection = (output: AsideOutput | undefined, { onEscape, onPointerAt, shown, onOpenAgentChat }: GadgetConnectionHandlers) => {
  const { api, user } = useApi()
  const notice = useConnectionNotice()
  const waiting = useAccessWaiting()
  // The API the connection opens the workspace, or the gadget's link, with, read when it connects.
  const latestApi = useRef(api)
  // Whether the viewer builds in each workspace, as its owner (listed with no role) or anyone it
  // was shared with to build, read when it connects: whoever does is never view only, and is not
  // asked about it. Read again when its page asks to show a run.
  const workspaces = useWorkspaces()
  const latestWorkspaces = useRef(workspaces)
  useLayoutEffect(() => {
    latestWorkspaces.current = workspaces
  }, [workspaces])
  const builds = (workspaceId: string) => {
    const listed = latestWorkspaces.current
    const workspace = listed.status === 'ready' ? listed.workspaces.find(({ id }) => id === workspaceId) : undefined
    return workspace !== undefined && workspace.role !== 'use'
  }
  const key = output?.type === 'gadget' ? `${output.workspaceId}/${output.workpieceId}/${output.urlId ?? ''}` : undefined
  const [current, setCurrent] = useState<{ key?: string; connection?: GadgetConnection }>({})
  if (current.key !== key) {
    // Creating one is free; it connects only when started, in the effect below.
    const connection = output && key
      ? new GadgetConnection(() => overseerFor(latestApi.current, output), output.workpieceId, {
          chatId: output.chatId,
          viewerId: user.id,
          onEscape,
          onPointerAt,
          // Beside a chat, what its page logs is the chat's to send to its agent.
          onConsoleLog: (log, chatId) => {
            if (chatId !== undefined) capturedLogs.add(CapturedLogs.key(output.workspaceId, chatId), [{ ...log, source: 'page' }])
          },
          connection: notice ?? undefined,
          // While the user is asked to confirm their access to it, which its loading waits on.
          waitsOnViewer: () => waiting(output.workspaceId, output.workpieceId),
          // Someone it was shared with, or anyone whose workspace is not listed yet, as after
          // following a link to it, may hold it to view only, as may anyone opening it by its
          // link alone, which is a session to use it whatever they hold of the workspace.
          mayBeViewOnly: () => output.urlId !== undefined || !builds(output.workspaceId),
          // Its page goes on asking after it has gone, or while it is hidden: only a page still
          // connected, of a gadget still in sight, takes the viewer away. Opened by its link
          // alone, its runs' chats are the workspace's, which is not opened.
          onOpenAgentChat: onOpenAgentChat && output.urlId === undefined ? (async (chatToken, signal) => {
            if (!builds(output.workspaceId) || shown?.() === false) return
            const chatId = await findAgentChat(latestApi.current.openWorkspace(output.workspaceId), chatToken)
            if (!signal.aborted && shown?.() !== false) onOpenAgentChat({ workspaceId: output.workspaceId, workpieceId: output.workpieceId, chatId })
          }) : undefined,
        })
      : undefined
    setCurrent({ key, connection })
  }
  const { connection } = current

  useEffect(() => {
    connection?.start()
    return () => connection?.stop()
  }, [connection])

  // Before it starts, so that one made in the same commit starts with the chat it is shown with.
  const chatId = output?.chatId
  useLayoutEffect(() => {
    connection?.showWith(chatId)
  }, [connection, chatId])

  // Before the effect above, so a connection made in the same commit starts on the new API.
  useLayoutEffect(() => {
    if (latestApi.current === api) return
    latestApi.current = api
    connection?.reconnect()
  }, [api, connection])

  const snapshot = useSyncExternalStore(connection?.subscribe ?? noSubscription, connection?.getSnapshot ?? nothing)
  return { connection, snapshot }
}
