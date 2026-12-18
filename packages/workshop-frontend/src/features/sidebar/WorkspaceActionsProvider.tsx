import { createContext, useContext, useEffect, useRef, useState, type ReactNode } from 'react'
import { useKumoToastManager } from '@cloudflare/kumo'
import { useNavigate, useRouter } from '@tanstack/react-router'
import type { RpcStub } from 'capnweb'
import type { Overseer, WorkspaceMetadataWithTimestamps } from '@gadgets/workshop-shared/api'
import { useAuthenticatedApi } from '../../AuthContext'
import ShareModal from '../../ShareModal'
import DeleteConfirmationDialog from '../../components/DeleteConfirmationDialog'
import type { SidebarChat } from './sidebarModel'
import { useSidebarData } from './SidebarDataProvider'

type Workspace = WorkspaceMetadataWithTimestamps

/** What a sidebar row's `⋯` menu can do. The workspace list is live, so none of these keeps local state. */
export type WorkspaceActions = {
  onTogglePin: (workspace: Workspace) => void
  onRenameWorkspace: (workspace: Workspace, title: string) => void
  onRenameChat: (chat: SidebarChat, title: string) => void
  /** `chat` is set for a workspace the sidebar shows as a chat, whose whole workspace is shared. */
  onShare: (workspace: Workspace, chat?: { title: string }) => void
  /** Asks first; deletes the user's own workspace, or leaves one shared with them. */
  onDelete: (workspace: Workspace, title: string, kind: 'project' | 'chat') => void
  /** Asks first. */
  onDeleteChat: (chat: SidebarChat) => void
}

const WorkspaceActionsContext = createContext<WorkspaceActions | null>(null)

// How many times a share dialog opened from the sidebar has closed, by workspace id, so the open
// workspace's page can read again who has access after a share it didn't open itself.
const SharingVersionsContext = createContext<Readonly<Record<string, number>>>({})

/**
 * Owns the sidebar's workspace and chat actions and the dialogs they open (share, delete, leave),
 * the same RPCs the classic workspace list made.
 */
export const WorkspaceActionsProvider = ({ children }: { children: ReactNode }) => {
  const { authenticatedApi, currentUser } = useAuthenticatedApi()
  const toasts = useKumoToastManager()
  const { model, loading } = useSidebarData()
  const navigate = useNavigate()
  const router = useRouter()

  const [deleteTarget, setDeleteTarget] = useState<{ workspace: Workspace; title: string; kind: 'project' | 'chat' } | null>(null)
  const [chatDeleteTarget, setChatDeleteTarget] = useState<SidebarChat | null>(null)
  const [deleting, setDeleting] = useState(false)
  const [share, setShare] = useState<{ overseer: RpcStub<Overseer>; metadata: Workspace; chat?: { title: string } } | null>(null)
  const [sharingVersions, setSharingVersions] = useState<Readonly<Record<string, number>>>({})

  const shareRef = useRef(share)
  shareRef.current = share
  // Bumped by every Share and on unmount, so a getMetadata() that resolves late disposes its stub
  // instead of publishing it over a newer one, or after the provider is gone.
  const shareRequest = useRef(0)
  useEffect(() => () => {
    shareRequest.current++
    shareRef.current?.overseer[Symbol.dispose]()
  }, [])

  const closeShare = () => {
    shareRequest.current++
    share?.overseer[Symbol.dispose]()
    setShare(null)
    if (share) {
      const workspaceId = share.metadata.id
      setSharingVersions(versions => ({ ...versions, [workspaceId]: (versions[workspaceId] ?? 0) + 1 }))
    }
  }

  const withOverseer = async (workspaceId: string, call: (overseer: RpcStub<Overseer>) => Promise<void>) => {
    using overseer = authenticatedApi.openWorkspace(workspaceId)
    await call(overseer)
  }

  const actions: WorkspaceActions = {
    onTogglePin: (workspace) => {
      authenticatedApi.setWorkspacePinned(workspace.id, !workspace.pinned).catch((err: unknown) => {
        console.error('Failed to pin workspace:', err)
        toasts.add({ title: workspace.pinned ? 'Failed to unpin' : 'Failed to pin', variant: 'error' })
      })
    },
    onRenameWorkspace: (workspace, title) => {
      withOverseer(workspace.id, (overseer) => overseer.setTitle(title)).catch((err: unknown) => {
        console.error('Failed to rename workspace:', err)
        toasts.add({ title: 'Failed to rename project', variant: 'error' })
      })
    },
    onRenameChat: (chat, title) => {
      withOverseer(chat.workspaceId, (overseer) => overseer.setChatTitle(chat.chatId, title)).catch((err: unknown) => {
        console.error('Failed to rename chat:', err)
        toasts.add({ title: 'Failed to rename chat', variant: 'error' })
      })
    },
    onShare: async (workspace, chat) => {
      const request = ++shareRequest.current
      let overseer: RpcStub<Overseer> | null = authenticatedApi.openWorkspace(workspace.id)
      try {
        const metadata = await overseer.getMetadata()
        if (request !== shareRequest.current) return
        shareRef.current?.overseer[Symbol.dispose]()
        const published = { overseer, metadata: { ...workspace, ...metadata }, chat }
        // Owned by the ref at once, so an unmount before the next render still disposes it.
        shareRef.current = published
        setShare(published)
        overseer = null
      } catch (err) {
        console.error('Failed to open workspace for sharing:', err)
        if (request === shareRequest.current) toasts.add({ title: 'Failed to open share settings', variant: 'error' })
      } finally {
        overseer?.[Symbol.dispose]()
      }
    },
    onDelete: (workspace, title, kind) => setDeleteTarget({ workspace, title, kind }),
    onDeleteChat: setChatDeleteTarget,
  }

  const confirmDelete = async () => {
    if (!deleteTarget) return
    const { workspace, kind } = deleteTarget
    // A loose chat's Delete takes its whole workspace, which is only right while it is still
    // shown as a chat: the live model may have made it a project since the dialog opened.
    if (kind === 'chat' && (loading || !model.chats.some((item) => item.workspace.id === workspace.id))) {
      toasts.add({ title: 'Not deleted: this chat may now be a project. Try again.', variant: 'error' })
      setDeleteTarget(null)
      return
    }
    setDeleting(true)
    try {
      if (workspace.owner) await authenticatedApi.dismissSharedWorkspace(workspace.id)
      else await withOverseer(workspace.id, (overseer) => overseer.deleteSelf())
      // The page on screen was the workspace's, which is gone (or no longer listed).
      if (router.state.location.pathname === `/workspace/${encodeURIComponent(workspace.id)}`) {
        void navigate({ to: '/' })
      }
    } catch (err) {
      console.error('Failed to delete workspace:', err)
      toasts.add({ title: workspace.owner ? 'Failed to leave' : 'Failed to delete', variant: 'error' })
    } finally {
      setDeleting(false)
      setDeleteTarget(null)
    }
  }

  const confirmDeleteChat = async () => {
    if (!chatDeleteTarget) return
    setDeleting(true)
    try {
      await withOverseer(chatDeleteTarget.workspaceId, (overseer) => overseer.deleteChat(chatDeleteTarget.chatId))
    } catch (err) {
      console.error('Failed to delete chat:', err)
      toasts.add({ title: 'Failed to delete chat', variant: 'error' })
    } finally {
      setDeleting(false)
      setChatDeleteTarget(null)
    }
  }

  const leaving = deleteTarget?.workspace.owner !== undefined
  return (
    <WorkspaceActionsContext.Provider value={actions}>
      <SharingVersionsContext.Provider value={sharingVersions}>{children}</SharingVersionsContext.Provider>
      <DeleteConfirmationDialog
        open={deleteTarget !== null}
        onOpenChange={(open) => { if (!open) setDeleteTarget(null) }}
        isDeleting={deleting}
        title={leaving ? 'Leave project' : deleteTarget?.kind === 'chat' ? 'Delete chat' : 'Delete project'}
        description={leaving
          ? `Remove "${deleteTarget?.title}" from your sidebar? Its link still opens it while you have access.`
          : deleteTarget?.kind === 'chat'
            ? `Delete "${deleteTarget.title}" and its workspace? This cannot be undone.`
            : `Delete "${deleteTarget?.title}" with all its chats and gadgets? This cannot be undone.`}
        confirmLabel={leaving ? 'Leave' : 'Delete'}
        confirmingLabel={leaving ? 'Leaving…' : 'Deleting…'}
        onConfirm={confirmDelete}
      />
      <DeleteConfirmationDialog
        open={chatDeleteTarget !== null}
        onOpenChange={(open) => { if (!open) setChatDeleteTarget(null) }}
        isDeleting={deleting}
        title="Delete chat"
        description={`Delete "${chatDeleteTarget?.title || 'Untitled chat'}"? Its pending actions are rejected. This cannot be undone.`}
        onConfirm={confirmDeleteChat}
      />
      {share && (
        <ShareModal
          open
          onClose={closeShare}
          overseer={share.overseer}
          metadata={share.metadata}
          target={{ kind: 'workspace' }}
          chatOutsideProject={share.chat}
          currentUser={currentUser}
          authenticatedApi={authenticatedApi}
        />
      )}
    </WorkspaceActionsContext.Provider>
  )
}

/** The sidebar's workspace and chat actions. Must be rendered inside WorkspaceActionsProvider. */
export const useWorkspaceActions = (): WorkspaceActions => {
  const actions = useContext(WorkspaceActionsContext)
  if (!actions) throw new Error('useWorkspaceActions must be used inside WorkspaceActionsProvider')
  return actions
}

/**
 * Bumped whenever a share dialog the sidebar opened for `workspaceId` closes. Zero outside
 * WorkspaceActionsProvider.
 */
export const useSidebarSharingVersion = (workspaceId: string | undefined): number => {
  const versions = useContext(SharingVersionsContext)
  return workspaceId === undefined ? 0 : versions[workspaceId] ?? 0
}
