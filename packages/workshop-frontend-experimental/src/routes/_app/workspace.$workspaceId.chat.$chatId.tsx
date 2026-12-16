import { useCallback, useState } from 'react'
import { createFileRoute, notFound, useLocation, useNavigate, useRouter } from '@tanstack/react-router'
import { HeaderBubble } from '@gadgets/ui'
import { formatAsideRef, isApp, itemPage, parseAsideRef, spotFor, validateAsideParam } from '@/aside/asideItems'
import { asideItemIcon } from '@/aside/asideItemIcon'
import { useSharedChatLibrary } from '@/aside/ChatLibraryContext'
import { useGadgetLooks } from '@/library/useGadgetLooks'
import { useChatLibrary } from '@/aside/useChatLibrary'
import { carryAside, useAsideNavigation } from '@/aside/useAsideNavigation'
import { paneFocus } from '@/aside/PaneFocus'
import { LIBRARY_PICKER, LibraryPicker } from '@/blocks/LibraryPicker'
import type { ChatAttachment, ConnectionItem, ItemFocus, OutputItem } from '@/chat/chatItems'
import { ChatPane } from '@/chat/ChatPane'
import { useApproveCreation } from '@/connections/ApproveCreation'
import { SetUpConnection, type ConnectionRequest } from '@/connections/SetUpConnection'
import { usePreferences } from '@/prefs/UserPreferencesContext'
import { setChatPinned } from '@/workspaces/pinnedChats'
import { recentChatKey } from '@/workspaces/recentChats'
import { workspaceAddressOf, workspaceIdOf } from '@/workspaces/workspaceUrlIds'

/**
 * One chat in a workspace, and what is shown beside it (`?open=`, see `asideItems`), which the
 * frame lays out (`_app`): at the spot `?at=` names, where it is a gadget whose page said where
 * the user was in it.
 */
export const Route = createFileRoute('/_app/workspace/$workspaceId/chat/$chatId')({
  // The workspace as every page of it has it: named by its id or its url id, and read as its id.
  params: {
    parse: ({ workspaceId, chatId }) => {
      const id = Number(chatId)
      if (!Number.isSafeInteger(id) || id < 0) throw notFound()
      return { workspaceId: workspaceIdOf(workspaceId) ?? workspaceId, chatId: id }
    },
    stringify: ({ workspaceId, chatId }) => ({ workspaceId: workspaceAddressOf(workspaceId), chatId: String(chatId) }),
  },
  validateSearch: (search: Record<string, unknown>): { open?: string; at?: string } => {
    const open = validateAsideParam(search.open)
    return { open, at: spotFor(search, open) }
  },
  component: WorkspaceChat,
})

function WorkspaceChat() {
  const { workspaceId, chatId } = Route.useParams()
  const initialTitle = useLocation({ select: (location) => location.state.chatTitle })
  const navigate = useNavigate()
  const router = useRouter()
  const aside = useAsideNavigation()
  const preferences = usePreferences()
  // Stable, or every row of the chat renders again.
  const openAttachment = useCallback(
    (file: ChatAttachment) => aside.show(formatAsideRef({ kind: 'file', fileId: file.id }), { workspaceId, chatId }),
    [aside, workspaceId, chatId],
  )
  const openOutput = useCallback(
    (output: OutputItem) => aside.show(formatAsideRef({ kind: 'output', workpieceId: output.workpieceId }), { workspaceId, chatId }),
    [aside, workspaceId, chatId],
  )
  const openConnection = useCallback(
    ({ gatekeeperId, item }: { gatekeeperId: number; item?: string }) => aside.show(formatAsideRef({ kind: 'connection', gatekeeperId, item }), { workspaceId, chatId }),
    [aside, workspaceId, chatId],
  )
  // What a sent message says its sender was looking at: the gadget beside the chat, at that spot,
  // which the composer then offers again, as the message has it.
  const openFocus = useCallback(
    ({ gadgetId, spot }: ItemFocus) => {
      paneFocus.open(workspaceId, { gadgetId, spot })
      aside.show(formatAsideRef({ kind: 'output', workpieceId: gadgetId }), { workspaceId, chatId }, spot?.anchor)
    },
    [aside, workspaceId, chatId],
  )
  const outputHref = useCallback(
    (output: OutputItem) =>
      router.buildLocation({ ...itemPage(workspaceId, { kind: 'output', workpieceId: output.workpieceId }, isApp(output)), search: { chat: chatId } }).href,
    [router, workspaceId, chatId],
  )
  // The connection request being set up, kept as the dialog closes so that it does not change as
  // it goes, and left behind with its chat.
  const at = `${workspaceId}/${chatId}`
  const [setUp, setSetUp] = useState<{ at: string; request: ConnectionRequest; open: boolean }>()
  const setUpConnection = useCallback((request: ConnectionItem) => setSetUp({ at, request, open: true }), [at])
  const { approveCreation, dialog: creationDialog } = useApproveCreation(workspaceId)
  return (
    <>
    <ChatPane
      // Keyed, so each chat gets its own session rather than reusing the previous one's.
      key={`${workspaceId}/${chatId}`}
      workspaceId={workspaceId}
      chatId={chatId}
      initialTitle={initialTitle}
      // What the workspace has made that is shown beside the chat stays beside the workspace. Read
      // when asked for, so that showing something does not render the chat again.
      onOpenWorkspace={() =>
        navigate({ to: '/workspace/$workspaceId', params: { workspaceId }, search: { open: carryAside(preferences, router.state.location.search.open, { workspaceId }) } })
      }
      onOpenAgent={(agentKey) => navigate({ to: '/workspace/$workspaceId/agent/$agentKey', params: { workspaceId, agentKey } })}
      // To its workspace's page, which lists what is left, in the deleted chat's place in the history.
      onDeleted={() => {
        setChatPinned(preferences, { key: recentChatKey(workspaceId, chatId), title: '' }, false)
        void navigate({ to: '/workspace/$workspaceId', params: { workspaceId }, search: { open: carryAside(preferences, router.state.location.search.open, { workspaceId }) }, replace: true })
      }}
      onOpenSettings={() =>
        navigate({ to: '/workspace/$workspaceId/chat/$chatId/settings', params: { workspaceId, chatId }, search: {}, state: { fromChat: true } })
      }
      headerEnd={<ChatLibraryPicker workspaceId={workspaceId} chatId={chatId} />}
      onOpenAttachment={openAttachment}
      onOpenOutput={openOutput}
      onOpenConnection={openConnection}
      onOpenFocus={openFocus}
      outputHref={outputHref}
      onSetUpConnection={setUpConnection}
      onApproveCreation={approveCreation}
    />
    {creationDialog}
    {setUp?.at === at && (
      <SetUpConnection
        key={setUp.request.requestId}
        workspaceId={workspaceId}
        request={setUp.request}
        open={setUp.open}
        // Only its own: one whose Add lands after the dialog was dismissed, and another request
        // set up, leaves that one open.
        onOpenChange={(open) => setSetUp((current) =>
          current?.request.requestId === setUp.request.requestId ? { ...current, open } : current)}
      />
    )}
    </>
  )
}

/**
 * The library's button at the end of the chat's header: what the workspace has made, to show
 * beside the chat. Its own component, so that what it reads renders it alone, not the chat. While
 * something is shown beside the chat the button is in the side pane's header instead, which it
 * slides over to and back from (`LIBRARY_PICKER`).
 */
const ChatLibraryPicker = ({ workspaceId, chatId }: { workspaceId: string; chatId: number }) => {
  const shared = useSharedChatLibrary(workspaceId, chatId)
  const fallback = useChatLibrary(shared ? undefined : { workspaceId, chatId })
  const { items, reading } = shared ?? fallback
  const shown = Route.useSearch({ select: (search) => search.open })
  const aside = useAsideNavigation()
  const gadgetLook = useGadgetLooks()
  if (parseAsideRef(shown)) return null
  return (
    <HeaderBubble name={LIBRARY_PICKER} origin="end">
      <LibraryPicker
        items={items.map((item) => ({ key: item.key, title: item.title, icon: asideItemIcon(item, gadgetLook) }))}
        reading={reading}
        onSelect={(key) => aside.show(key, { workspaceId, chatId })}
        align="end"
      />
    </HeaderBubble>
  )
}
