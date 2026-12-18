import { useEffect, useLayoutEffect, useRef, useState, type ReactNode, type RefObject } from 'react'
import { useMatch, useNavigate, useRouter } from '@tanstack/react-router'
import { cn } from '@cloudflare/kumo/utils'
import { getSnapshotSharingErrorCode, SNAPSHOT_SHARING_ERROR_CODES } from '@gadgets/workshop-shared/api'
import { AlertCircleIcon, GitMergeIcon, NotepadTextDashedIcon, SquareLock01Icon } from '@/components/icons'
import { FileView } from '@/blocks/FileView'
import { GadgetFrame } from '@/blocks/GadgetFrame'
import { UiUnderway } from '@/blocks/UiUnderway'
import { PaneNotice } from '@/blocks/PaneNotice'
import { PaneStatus } from '@/blocks/PaneStatus'
import { TemplateOffer } from '@/blocks/TemplateOffer'
import { appPinSource } from '@/blocks/pinDrag'
import { SidePane, type SidePaneItem } from '@/blocks/SidePane'
import { WorktreeView } from '@/blocks/WorktreeView'
import { useDocumentTitle } from '@/hooks/useDocumentTitle'
import { useEscapeBack } from '@/hooks/useEscapeBack'
import { usePointerNearTop } from '@/hooks/usePointerNearTop'
import { useAccessQuestion, useAskAccessAgain } from '@/connections/ObserverAccessProvider'
import type { CodeLines } from '@/components/CodeEditor'
import { historyEntry } from '@/gadgets/codeHistory'
import { GadgetCodeView } from '@/gadgets/GadgetCodeView'
import { GadgetSettingsPane } from '@/gadgets/GadgetSettingsPane'
import { useGadgetExports } from '@/gadgets/useGadgetExports'
import { DEFAULT_GADGET_SETTINGS_TAB, type GadgetSettingsTab } from '@/gadgets/GadgetSettingsView'
import { CreateTemplate } from '@/library/CreateTemplate'
import { useMadeTemplates } from '@/library/useMadeTemplates'
import { ShareWorkspaceDialog } from '@/workspaces/ShareWorkspaceDialog'
import { useWorkspaces } from '@/workspaces/WorkspacesContext'
import { WorkspaceStorageNotice } from '@/workspaces/WorkspaceStorageNotice'
import { formatActivity, webUrl } from '@gadgets/ui'
import { usePreferences, usePreferencesSnapshot } from '@/prefs/UserPreferencesContext'
import { useWorkspaceChats } from '@/workspaces/useWorkspaceChats'
import { asideItemIcon } from './asideItemIcon'
import { formatAsideRef, isApp, type AsideFile, type AsideItem, type AsideOutput } from './asideItems'
import type { GadgetUi } from './GadgetConnection'
import { GadgetAskDock } from './GadgetAskDock'
import { itemChats } from './itemChats'
import { lastShown } from './lastShown'
import { useFilePreview, type FileState } from './useFilePreview'
import { carryAside } from './useAsideNavigation'
import { unsentWork } from '@/hooks/unsentWork'
import { useConnectionPreview } from './useConnectionPreview'
import { useGadgetConnection } from './useGadgetConnection'
import { useGadgetFocus, type SpotAddress } from './useGadgetFocus'
import { SINCE_MADE, useWorktree } from './useWorktree'

export type AsidePaneProps = {
  /** The one shown. */
  item: AsideItem
  /** An address for it, to copy. */
  link?: string
  /** It fills the window, beside the page or as the page. */
  fullScreen?: boolean
  /**
   * Has it fill the window, or go back. Stable: a gadget's page asks to leave full screen with
   * Escape, through the connection it was made with.
   */
  onFullScreenChange: (on: boolean) => void
  /** Filling a narrow screen, where it does not grow any further (see `SidePane`). */
  narrow?: boolean
  /** Goes to the chat an update of a gadget from its template, made in its settings, was proposed in, which is where it is tried. */
  onUpdateProposed?: (output: AsideOutput, chatId: number) => void
  /** A gadget shown was deleted from its settings: go somewhere that still is. */
  onDeleted?: (output: AsideOutput) => void
  /**
   * The spot within a gadget shown that the address names, which its page is sent to and changes
   * as the user moves about in it (`useGadgetFocus`). Left out, the spot is kept only while the
   * pane is there.
   */
  spot?: SpotAddress
} & (
  | {
      /** Beside the page: one of what can be shown beside the chat. */
      placement: 'beside'
      onHide: () => void
      /** Everything the page has to show beside it, and showing another of them (see `SidePane`). */
      choices?: { items: readonly AsideItem[]; onSelect: (key: string) => void }
      /** Goes to its own page, where it is as it is kept, without the changes of the chat beside it. */
      onOpenPage?: () => void
      /** It takes all of the page's room, and `onShrink` has it back beside the page (see `SidePane`). */
      expanded?: boolean
      onShrink?: () => void
      /** Has it take all of the page's room, from its size menu (see `SidePane`). */
      onExpand?: () => void
      /** The page it is beside is a chat, or one about to be (see `SidePane`). */
      besideChat?: boolean
    }
  | {
      /** The page itself. */
      placement: 'page'
      /**
       * Goes to a gadget's settings page, with the title it has now. Left out where the viewer may
       * not change it, which leaves them out of its menu. Beside the page they are shown in its
       * place instead, for whoever builds in its workspace.
       */
      onOpenSettings?: (output: AsideOutput, title: string) => void
      /** On a narrow screen, up to what it is in. */
      onBack?: () => void
      /**
       * Goes to a chat in its workspace with it beside it, and `onNewChat` starts one there, greeted
       * by its name.
       */
      onOpenChat?: (chat: { id: number; title?: string }) => void
      onNewChat?: (title: string) => void
      /** The chat it was opened from, which Chat offers first, as the way back to it. */
      fromChat?: { chatId: number; onBack: () => void }
    }
)

const paneItem = (item: AsideItem, title = item.title): SidePaneItem => ({
  key: item.key,
  title,
  icon: asideItemIcon(item),
  // A gadget, which the library has, is pinned to the sidebar by its title; a worktree is not.
  pin: item.kind === 'output' && item.output.type === 'gadget'
    ? appPinSource({ workspaceId: item.output.workspaceId, workpieceId: item.output.workpieceId, title, icon: item.output.format?.icon })
    : undefined,
})

/**
 * A file or an output, as the card that shows it: beside the page, or as the page. A gadget runs
 * live in it, and keeps running from one placement to the other where both show it alike, as
 * beside a workspace's page: what is shown is keyed by the item alone. Beside a chat it has the
 * chat's changes, which its own page does not, so going there loads it as it is kept.
 */
export const AsidePane = (props: AsidePaneProps) => {
  const { item, link, onFullScreenChange, narrow, onUpdateProposed, onDeleted } = props
  const onOpenSettingsPage = props.placement === 'page' ? props.onOpenSettings : undefined
  const fullScreen = !narrow && props.fullScreen === true
  const askAccessAgain = useAskAccessAgain()
  const frame = useRef<HTMLIFrameElement>(null)
  // Full screen, the bar that brings the header back shows as the pointer nears the top, over the
  // gadget's page too, which says where it is in its own frame.
  const pointer = usePointerNearTop(fullScreen, NEAR_TOP)
  const navigate = useNavigate()
  const router = useRouter()
  const preferenceStore = usePreferences()
  // Whether the gadget is in sight, not hidden behind its code or settings, whether the pane fills
  // a narrow screen, whether it is beside the page in part of its room, and the chat whose page
  // that is, as they are when its page asks to show a run.
  const inSight = useRef<{ gadget: boolean; narrow: boolean; beside: boolean; chatPage?: { workspaceId: string; chatId: number } }>({ gadget: false, narrow: false, beside: false })
  const chatPage = useMatch({ from: '/_app/workspace/$workspaceId/chat/$chatId', shouldThrow: false, select: ({ params }) => params })
  const { connection, snapshot } = useGadgetConnection(item.kind === 'output' ? item.output : undefined, {
    onEscape: () => onFullScreenChange(false),
    onPointerAt: (y) => pointer.report((frame.current?.getBoundingClientRect().top ?? 0) + y),
    shown: () => inSight.current.gadget,
    // The run's chat, with the gadget kept beside it, but where that would cover the chat. Full
    // screen is left on the way, as it is on going anywhere else.
    //
    // A passive request only swaps the chat beside the gadget, leaving the gadget where it is and
    // Back as it was, so it replaces the history entry, keeping whether that showed the aside. It
    // swaps only a chat for a chat: not where the gadget is the page, fills the window or the
    // page's room (the move would undo that), not from a workspace's or a new chat's page, and not
    // while the page holds unsent work, such as a draft in the composer, that the swap would lose.
    onOpenAgentChat: ({ workspaceId, workpieceId, chatId, passive }) => {
      const open = formatAsideRef({ kind: 'output', workpieceId })
      if (passive) {
        const { location } = router.state
        const { beside, chatPage: page } = inSight.current
        if (!beside || page?.workspaceId !== workspaceId || page.chatId === chatId || unsentWork.has()) {
          return
        }
        void navigate({
          to: '/workspace/$workspaceId/chat/$chatId',
          params: { workspaceId, chatId },
          search: { open: carryAside(preferenceStore, open, { workspaceId, chatId }), at: location.search.at },
          replace: true,
          state: { asideOpenedHere: location.state.asideOpenedHere },
        })
        return
      }
      void navigate({
        to: '/workspace/$workspaceId/chat/$chatId',
        params: { workspaceId, chatId },
        search: { open: inSight.current.narrow ? undefined : carryAside(preferenceStore, open, { workspaceId, chatId }) },
      })
    },
  })
  useEffect(() => connection?.showIn(() => frame.current?.contentWindow), [connection])
  // What a connection reaches, as its service's own code draws it, read-only, its waiting changes marked.
  const { preview, ui: previewUi } = useConnectionPreview(item.kind === 'connection' ? item.connection : undefined, {
    onEscape: () => onFullScreenChange(false),
    onPointerAt: (y) => pointer.report((frame.current?.getBoundingClientRect().top ?? 0) + y),
  })
  useEffect(() => preview?.showIn(() => frame.current?.contentWindow), [preview])
  const fileState = useFilePreview(item.kind === 'file' ? item.file : undefined)
  // A gadget's, which a worktree, with no settings of its own, is not.
  const gadget = item.kind === 'output' && item.output.type === 'gadget' ? item.output : undefined
  // Where the user is in it, for the address and for the composer to offer a message. Titled only
  // once its workspace has said it is one of its gadgets, which is when a message can name it.
  useGadgetFocus({
    connection,
    gadget: gadget && { workspaceId: gadget.workspaceId, gadgetId: gadget.workpieceId, title: snapshot.title, pendingChatId: snapshot.pendingChatId, icon: gadget.format?.icon },
    spot: props.spot,
    frame,
    narrow: narrow === true,
  })
  // A gadget's settings, connections and code are its workspace's, which whoever it was shared
  // with to use does not build in, rename or delete there.
  const workspaces = useWorkspaces()
  const listed = item.kind === 'output' && workspaces.status === 'ready'
    ? workspaces.workspaces.find(({ id }) => id === item.output.workspaceId)
    : undefined
  const readsCode = gadget !== undefined && listed !== undefined && listed.role !== 'use'
  const title = snapshot.title ?? (fileState.status === 'ready' ? fileState.file.name : item.title)
  // Exported by whoever can use it, as the backend lets them, with the chat's changes where it is
  // shown from one; saved to their accounts by whoever builds where it is. A snapshot, for whoever
  // may only view it, has nothing of the live gadget's to export.
  const exports = useGadgetExports(snapshot.viewOnly ? undefined : gadget, title, { saves: readsCode })
  // Why taking the snapshot again did not go, until it is put away.
  const [refreshProblem, setRefreshProblem] = useState<string>()
  // Its code, shown in its place, over it: the gadget keeps running under it, so that going back is
  // to it as it was, and the code, opened again, is at the file it was left at. Kept by the item it
  // is of, so that another starts as itself.
  const [code, setCode] = useState<{ key: string; open: boolean; file?: string; lines?: CodeLines }>()
  const codeHere = code?.key === item.key ? code : undefined
  const viewingCode = gadget !== undefined && codeHere?.open === true
  // Its settings page, beside the page: the one page that is the route's as the page itself, here
  // in the pane's place, which keeps the gadget running behind it. Kept by the item it is of.
  const [settings, setSettings] = useState<{ key: string; open: boolean; tab: GadgetSettingsTab }>()
  const settingsHere = settings?.key === item.key ? settings : undefined
  const viewingSettings = gadget !== undefined && readsCode && props.placement === 'beside' && settingsHere?.open === true
  const besideInPart = props.placement === 'beside' && !fullScreen && props.expanded !== true
  const chatPageWorkspaceId = chatPage?.workspaceId
  const chatPageChatId = chatPage?.chatId
  useLayoutEffect(() => {
    inSight.current = {
      gadget: !viewingCode && !viewingSettings,
      narrow: narrow === true,
      beside: besideInPart,
      chatPage: chatPageWorkspaceId === undefined || chatPageChatId === undefined ? undefined : { workspaceId: chatPageWorkspaceId, chatId: chatPageChatId },
    }
  }, [viewingCode, viewingSettings, narrow, besideInPart, chatPageWorkspaceId, chatPageChatId])
  // As the page, it names the tab; beside one, the page does.
  useDocumentTitle(props.placement === 'page' ? (viewingCode ? `Code · ${title}` : title) : undefined)

  // Whoever builds in its workspace can invite people to a gadget, or make a template from it.
  // Its link is to its own page, without the chat it was shown from, whose changes are not for
  // whoever it lets in.
  const [inviting, setInviting] = useState(false)
  const [creating, setCreating] = useState<boolean>()
  // How copying the template's link last went, for a moment: the Share button says so.
  const [copy, setCopy] = useState<'copied' | 'failed'>()
  useEffect(() => {
    if (!copy) return
    const timer = setTimeout(() => setCopy(undefined), COPY_SHOWN_FOR)
    return () => clearTimeout(timer)
  }, [copy])
  // Refused without permission, and missing on a page not served securely.
  const copyLink = (href: string) => navigator.clipboard.writeText(new URL(href, window.location.href).href).then(() => setCopy('copied'), () => setCopy('failed'))
  const page = link && new URL(link)
  if (page) page.search = ''
  const builds = item.kind === 'output' && item.output.type !== 'worktree' && listed !== undefined && listed.role !== 'use' ? { output: item.output, workspace: listed } : undefined
  // Opening it asks the user to confirm their access, which is asked here, as the pane.
  const question = useAccessQuestion(gadget, title, snapshot.ui.status === 'loading')
  // It can't be opened as it is: not theirs to open, gone, or waiting on them to confirm their access.
  const blocked = gadget !== undefined && (question !== null || snapshot.ui.status === 'unconfirmed' || (snapshot.ui.status === 'failed' && snapshot.ui.reason !== undefined))
  // Where it stands as a template, which the Share menu's item says, and which is offered where it
  // can't be opened, where the workspace says. Read again once the dialog that changes it has closed.
  const made = useMadeTemplates(
    builds?.output.workspaceId ?? (blocked ? gadget?.workspaceId : undefined),
    builds?.output.workpieceId ?? (blocked ? gadget?.workpieceId : undefined),
    creating === true,
  )
  const stands: 'none' | 'changes' | 'current' = !made.templates || made.templates.length === 0 ? 'none' : made.templates.some(({ changes }) => changes) ? 'changes' : 'current'
  const templateId = made.templates?.[0]?.id
  const shareDisabledReason = snapshot.pendingChatId !== undefined ? 'Keep this gadget in chat first' : undefined
  const canShare = builds && snapshot.title !== undefined
  const share = canShare && !shareDisabledReason && (
    <>
      {page && (
        <ShareWorkspaceDialog
          workspaceId={builds.output.workspaceId}
          title={builds.workspace.title || 'Workspace'}
          page={page.href}
          gadget={{ id: builds.output.workpieceId, title }}
          open={inviting}
          onOpenChange={setInviting}
        />
      )}
      {creating !== undefined && (
        <CreateTemplate gadget={{ workspaceId: builds.output.workspaceId, workpieceId: builds.output.workpieceId, title }} open={creating} onOpenChange={setCreating} />
      )}
    </>
  )

  // Its settings go back on Escape as on their Back button, as on their own page. Full screen takes it first.
  useEscapeBack(viewingSettings && !fullScreen ? () => setSettings({ key: item.key, open: false, tab: settingsHere?.tab ?? DEFAULT_GADGET_SETTINGS_TAB }) : undefined)
  // Escape is for whatever has focus first, such as a menu that is open.
  useEffect(() => {
    if (!fullScreen) return
    const pressed = (event: KeyboardEvent) => {
      if (event.key === 'Escape' && !event.defaultPrevented) onFullScreenChange(false)
    }
    window.addEventListener('keydown', pressed)
    return () => window.removeEventListener('keydown', pressed)
  }, [fullScreen, onFullScreenChange])

  const { pendingChatId } = snapshot
  const content = item.kind === 'file' ? (
    <FileContent key={item.key} file={item.file} state={fileState} />
  ) : item.kind === 'connection' ? (
    <GadgetView key={item.key} title={title} ui={previewUi} frame={frame} onReload={preview?.reload} />
  ) : item.output.type === 'worktree' ? (
    <WorktreeContent key={item.key} worktree={item.output} />
  ) : (
    <>
      {/* One or the other, never both: the gadget is hidden, not gone, while its code is shown, so it keeps running. */}
      <div className={cn('min-h-0 flex-1 flex-col', viewingCode ? 'hidden' : 'flex')}>
        {/* On its own page there is no chat beside it to say how full its workspace is. */}
        {props.placement === 'page' && listed?.storageBytes !== undefined && (
          <div className="flex shrink-0 justify-center px-4 pt-4"><WorkspaceStorageNotice storageBytes={listed.storageBytes} className="max-w-full" /></div>
        )}
        {/* Made by a chat and not kept yet, it is that chat's alone: elsewhere, it says where it is. */}
        {gadget && pendingChatId !== undefined && gadget.chatId !== pendingChatId ? (
          <PaneNotice
            onTint
            icon={GitMergeIcon}
            title={`${title} isn’t kept yet`}
            description="It’s in the chat that made it, waiting for someone to keep it."
            action={{
              label: 'Open chat',
              onClick: () => void navigate({
                to: '/workspace/$workspaceId/chat/$chatId',
                params: { workspaceId: gadget.workspaceId, chatId: pendingChatId },
                search: { open: formatAsideRef({ kind: 'output', workpieceId: gadget.workpieceId }) },
              }),
            }}
          />
        ) : (
          <GadgetView
            key={item.key}
            title={title}
            ui={snapshot.ui}
            frame={frame}
            question={question}
            offer={blocked && templateId ? () => void navigate({ to: '/library/templates/$templateId', params: { templateId } }) : undefined}
            onReload={connection?.reload}
            onAskAccess={connection && (() => { askAccessAgain(); connection.reconnect() })}
          />
        )}
      </div>
      {viewingCode && gadget && (
        <div className="flex min-h-0 flex-1 flex-col">
          <GadgetCodeView
            key={item.key}
            workspaceId={gadget.workspaceId}
            gadget={{ id: gadget.workpieceId, title, chatId: gadget.chatId }}
            commitId={snapshot.commitId}
            known={snapshot.title !== undefined}
            file={codeHere?.file}
            onShowFile={(file) => setCode({ key: item.key, open: true, file })}
            lines={codeHere?.lines}
            onLinesChange={(lines) => setCode((was) => was && { ...was, lines })}
            frame="pane"
          />
        </div>
      )}
      {gadget && (
        <GadgetAskDock
          key={item.key}
          gadget={gadget}
          title={title}
          enabled={readsCode}
          // On a narrow screen what is beside a chat covers it.
          chatInSight={props.placement === 'beside' && !narrow}
          restricted={listed?.containsRestrictedData}
        />
      )}
    </>
  )
  // As its own page, a gadget names the workspace it is in and leads to a chat there with it
  // beside it, for whoever builds there: someone given it alone to use has no chats in it.
  const ownPage = props.placement === 'page' ? props : undefined
  const home = ownPage && readsCode ? listed : undefined
  const chatsWith = home && ownPage?.onOpenChat && ownPage.onNewChat ? { onOpenChat: ownPage.onOpenChat, onNewChat: ownPage.onNewChat } : undefined
  const workspaceChats = useWorkspaceChats(chatsWith && home?.id)
  const fromChat = ownPage?.fromChat
  const readChats = workspaceChats.status === 'ready' ? workspaceChats.chats : []
  const preferences = usePreferencesSnapshot()
  // The one it came from is the way back, first, and not offered again among the rest.
  const chats = home && workspaceChats.status !== 'loading'
    // Where they could not be read, there are none to offer, and Chat starts a new one.
    ? itemChats(readChats.filter(({ id }) => id !== fromChat?.chatId), home.id, item.key, (workspaceId, chatId) => lastShown(preferences, workspaceId, chatId))
    : undefined
  const pageParts = home && {
    chat: chatsWith && {
      chats: chats?.map(({ chatId, title: chatTitle, at, showing }) => ({ key: String(chatId), title: chatTitle, time: formatActivity(at), showing })),
      onOpenChat: (key: string) => chatsWith.onOpenChat({ id: Number(key), title: chats?.find(({ chatId }) => String(chatId) === key)?.title }),
      onNewChat: () => chatsWith.onNewChat(title),
      back: fromChat && {
        title: workspaceChats.status === 'ready' ? readChats.find(({ id }) => id === fromChat.chatId)?.title || 'Untitled chat' : undefined,
        onBack: fromChat.onBack,
      },
    },
  }
  // Beside the page its settings page is shown in the pane's place; as the page it is the route's.
  const openSettings = gadget && (props.placement === 'beside'
    ? (readsCode ? () => setSettings({ key: item.key, open: true, tab: settingsHere?.tab ?? DEFAULT_GADGET_SETTINGS_TAB }) : undefined)
    : onOpenSettingsPage && (() => onOpenSettingsPage(gadget, title)))
  const shared = {
    active: paneItem(item, title),
    people: snapshot.people,
    link,
    onReload: connection?.reload ?? preview?.reload,
    snapshot: connection && snapshot.viewOnly && {
      takenAt: snapshot.viewOnly.refreshedAt && formatActivity(snapshot.viewOnly.refreshedAt),
      onRefresh: () => {
        setRefreshProblem(undefined)
        connection.refreshSnapshot().catch((error: unknown) => setRefreshProblem(getSnapshotSharingErrorCode(error) === SNAPSHOT_SHARING_ERROR_CODES.disabled
          ? 'An administrator turned off gadget snapshot sharing.'
          : error instanceof Error ? error.message : String(error)))
      },
    },
    fullScreen,
    onFullScreenChange: narrow ? undefined : onFullScreenChange,
    pointerNearTop: pointer.near,
    onDownload: fileState.status === 'ready' ? fileState.download : undefined,
    exports: exports.menu,
    onOpenSettings: openSettings,
    onViewCode: readsCode ? () => setCode({ ...codeHere, key: item.key, open: !viewingCode }) : undefined,
    viewingCode,
    onInvite: canShare && page ? () => setInviting(true) : undefined,
    shareDisabledReason,
    // Up to date, there is nothing to release: what is left to do with it is send people its link.
    template: canShare ? { stands, copy, onOpen: stands === 'current' && templateId ? () => void copyLink(router.buildLocation({ to: '/library/templates/$templateId', params: { templateId } }).href) : () => setCreating(true) } : undefined,
    narrow,
  }

  // What became of an export, over the foot of the pane, and what a save asks with; then sharing.
  const exported = (
    <>
      {exports.status && <PaneStatus {...exports.status} />}
      {refreshProblem && <PaneStatus tone="failed" title="Couldn’t refresh the snapshot" description={refreshProblem} onDismiss={() => setRefreshProblem(undefined)} />}
      {share}
      {exports.dialogs}
    </>
  )
  const pane = props.placement === 'beside' ? (
    <SidePane
      {...shared}
      placement="beside"
      onHide={props.onHide}
      choices={props.choices && { items: props.choices.items.map((choice) => paneItem(choice)), onSelect: props.choices.onSelect }}
      expanded={props.expanded}
      onShrink={props.onShrink}
      onExpand={props.onExpand}
      besideChat={props.besideChat}
      // An app has a page of its own, and what else was made is the library's.
      openPage={openPage(item, props.onOpenPage)}
    >
      {content}
      {exported}
    </SidePane>
  ) : (
    <SidePane {...shared} {...pageParts} placement="page" onBack={props.onBack}>
      {content}
      {exported}
    </SidePane>
  )

  return (
    <>
      {viewingSettings && gadget && (
        <GadgetSettingsPane
          workspaceId={gadget.workspaceId}
          workpieceId={gadget.workpieceId}
          initialTitle={title}
          chatId={gadget.chatId}
          namesTab={false}
          tab={settingsHere?.tab ?? DEFAULT_GADGET_SETTINGS_TAB}
          onTabChange={(next) => setSettings({ key: item.key, open: true, tab: next })}
          onBack={() => setSettings({ key: item.key, open: false, tab: settingsHere?.tab ?? DEFAULT_GADGET_SETTINGS_TAB })}
          onDeleted={() => onDeleted?.(gadget)}
          onUpdateProposed={(chatId) => onUpdateProposed?.(gadget, chatId)}
          // By the spawner's id, which the agent's page takes to its agent.
          onOpenAgent={(spawnerId) => void navigate({ to: '/workspace/$workspaceId/agent/$agentKey', params: { workspaceId: gadget.workspaceId, agentKey: String(spawnerId) } })}
        />
      )}
      {/* The settings take the whole pane, header and all. Hidden, not gone, so that the gadget keeps running behind them. */}
      <div className={cn('min-h-0 flex-1 flex-col', viewingSettings ? 'hidden' : 'flex')}>{pane}</div>
    </>
  )
}

/**
 * Where the item is on its own, as the pane's menu offers it: an app's page, the library, the file
 * alone, or a connection's resource at its service, which is where it is edited.
 */
const openPage = (item: AsideItem, onOpenPage: (() => void) | undefined) => {
  if (item.kind === 'connection') {
    const href = webUrl(item.connection.url)
    return href ? { label: item.connection.service ? `Open in ${item.connection.service.name}` : 'Open in a new tab', onOpen: () => window.open(href, '_blank', 'noopener,noreferrer') } : undefined
  }
  return onOpenPage && { label: item.kind === 'file' ? 'Open on its own' : isApp(item.output) ? 'Open gadget' : 'Open in Library', onOpen: onOpenPage }
}

// How long the Share button shows how copying the template's link went.
const COPY_SHOWN_FOR = 1500

// How near the window's top, in pixels, the pointer brings back the bar to pull the header down by.
const NEAR_TOP = 100


const GadgetView = ({ title, ui, frame, question, offer, onReload, onAskAccess }: {
  title: string
  ui: GadgetUi
  frame: RefObject<HTMLIFrameElement | null>
  /** What its opening asks the user, as the pane, while it loads (`useAccessQuestion`). */
  question?: ReactNode
  /** Goes to the template made from it, offered at the top where it can't be opened. */
  offer?: () => void
  onReload?: () => void
  /** Opens it again, asking the user to confirm their access, which they did not. */
  onAskAccess?: () => void
}) => {
  const body = gadgetBody({ title, ui, frame, question, onReload, onAskAccess })
  if (!offer) return body
  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <div className="flex shrink-0 justify-center px-4 pt-4"><TemplateOffer onOpen={offer} /></div>
      {body}
    </div>
  )
}

const gadgetBody = ({ title, ui, frame, question, onReload, onAskAccess }: Omit<Parameters<typeof GadgetView>[0], 'offer'>) => {
  switch (ui.status) {
    case 'loading':
      return question || <PaneNotice title="Loading…" />
    case 'none':
      return <UiUnderway title="Its UI shows here" description="As soon as the gadget builds one." />
    case 'unconfirmed':
      // Its access is confirmed before it opens: cancelled, it is offered again rather than failed.
      return (
        <PaneNotice
          onTint
          icon={SquareLock01Icon}
          title={`Confirm your access to open ${title}`}
          description="It was shared with you and reads things kept in other services, such as a Google doc. Before it opens, confirm that your own accounts can see them too."
          action={onAskAccess && { label: 'Confirm access', onClick: onAskAccess }}
        />
      )
    case 'failed':
      return (
        <PaneNotice
          onTint
          icon={AlertCircleIcon}
          title={`Couldn’t show ${title}`}
          description={ui.message}
          action={onReload && { label: 'Try again', onClick: onReload }}
        />
      )
    case 'ready':
      // Keyed by the load, so that a reload starts the page over.
      return <GadgetFrame key={ui.load} ref={frame} page={ui.page} title={title} />
  }
}

const SIZE = new Intl.NumberFormat('en', { notation: 'compact', style: 'unit', unit: 'byte', unitDisplay: 'narrow' })

// A worktree's code, and what its agent did to it.
const WorktreeContent = ({ worktree }: { worktree: AsideOutput }) => {
  const { changes, code, show, comparing, compare } = useWorktree(worktree)
  return (
    <WorktreeView
      changes={changes.status === 'ready'
        ? { status: 'ready', changedFiles: changes.changed.size, commits: changes.commits.map(historyEntry) }
        : changes}
      comparing={comparing}
      onCompare={compare}
      since={SINCE_MADE}
      files={code.files}
      shown={code.shown}
      onShow={show}
      file={code.file}
      before={code.before}
      onRetry={code.retry}
    />
  )
}

const FileContent = ({ file, state }: { file: AsideFile; state: FileState }) => {
  switch (state.status) {
    case 'loading':
      return <PaneNotice title="Loading…" />
    case 'unreachable':
      return <PaneNotice onTint icon={NotepadTextDashedIcon} title={file.name} description="Open it from the chat it was sent in to see it." />
    case 'failed':
      return <PaneNotice onTint icon={AlertCircleIcon} title={`Couldn’t load ${file.name}`} description={state.message} />
    case 'ready': {
      const { name, mimeType, size } = state.file
      const details = [mimeType, size > 0 && SIZE.format(size)].filter(Boolean).join(' · ')
      const { preview } = state
      const shared = { name, details, onDownload: state.download }
      return <FileView {...shared} {...preview} />
    }
  }
}
