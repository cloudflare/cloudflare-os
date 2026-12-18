import { useEffect, useMemo, useState } from 'react'
import { RpcTarget } from 'capnweb'
import type { OutputSummary, WorkpieceSummary, WorkpiecesSubscriber, WorktreeSummary } from '@gadgets/workshop-shared/api'
import { useChatBeside } from '@/chat/useChatSession'
import { useLibrary } from '@/library/OutputsFeedContext'
import { useApi } from '@/rpc/ApiContext'
import { chatAsideItems, chatSnapshotAsideItems, workspaceAsideItems, type AsideItem } from './asideItems'
import type { BesideRef } from './useAsideNavigation'

/** Hears of read-only snapshot worktrees belonging to one chat, replacing the list once ready. */
class ChatSnapshotListener extends RpcTarget implements WorkpiecesSubscriber {
  private readonly items = new Map<number, WorktreeSummary>()
  private synced = false

  constructor(
    private readonly chatId: number,
    private readonly changed: (snapshots: WorktreeSummary[]) => void,
  ) {
    super()
  }

  entry(summary: WorkpieceSummary) {
    if (summary.type !== 'worktree' || summary.chatId !== this.chatId || summary.snapshotOfGadgetId === undefined) return
    this.items.set(summary.id, summary)
    if (this.synced) this.changed([...this.items.values()])
  }

  removed(id: number) {
    if (!this.items.delete(id)) return
    if (this.synced) this.changed([...this.items.values()])
  }

  ready() {
    this.synced = true
    this.changed([...this.items.values()])
  }
}

export type ChatLibrary = {
  /** What the page's workspace has made, most recent first (see `workspaceAsideItems`). */
  items: AsideItem[]
  /**
   * What is known of anything that can be shown from the page, to describe the one shown: the
   * items, and the files sent in what has been loaded of a chat, which are not listed.
   */
  known: AsideItem[]
  /** Everything the library has, as read, which the items of the workspace's are made from. */
  outputs: readonly OutputSummary[]
  /** The library is being read. */
  reading: boolean
  /** Why the library could not be read. */
  problem: string | undefined
  /** Reads it again after it could not be. */
  retry: (() => void) | undefined
}

const NONE: readonly OutputSummary[] = []

/**
 * What can be shown beside a chat, or beside its workspace's own page: what the workspace has
 * made, from the library the app keeps live. What a chat has made that the library
 * does not have yet is taken from what has been loaded of the conversation.
 */
const NO_SNAPSHOTS: readonly WorktreeSummary[] = []

export const useChatLibrary = (beside: BesideRef | undefined): ChatLibrary => {
  const workspaceId = beside?.workspaceId
  const chatId = beside?.chatId
  const { api, reconnecting } = useApi()
  const { chat: snapshot } = useChatBeside(workspaceId === undefined || chatId === undefined ? undefined : { workspaceId, chatId })
  const library = useLibrary()
  const outputs = library.status === 'ready' ? library.outputs : undefined
  const [granted, setGranted] = useState<{ workspaceId: string; chatId: number; snapshots: WorktreeSummary[] }>()

  useEffect(() => {
    if (workspaceId === undefined || chatId === undefined || reconnecting) return
    let current = true
    const overseer = api.openWorkspace(workspaceId)
    const lease = overseer.subscribeToWorkpieces(
      new ChatSnapshotListener(chatId, (snapshots) => {
        if (current) setGranted({ workspaceId, chatId, snapshots })
      }),
    )
    return () => {
      current = false
      void lease.then((held) => held[Symbol.dispose](), () => {})
      overseer[Symbol.dispose]()
    }
  }, [api, reconnecting, workspaceId, chatId])

  const snapshots = granted && granted.workspaceId === workspaceId && granted.chatId === chatId ? granted.snapshots : NO_SNAPSHOTS
  const fromChat = useMemo(() => {
    if (workspaceId === undefined || chatId === undefined) return []
    const transcriptItems = chatAsideItems(workspaceId, chatId, snapshot)
    const seen = new Set(transcriptItems.map(({ key }) => key))
    const snapshotItems = chatSnapshotAsideItems(workspaceId, chatId, snapshots).filter(({ key }) => !seen.has(key))
    return [...transcriptItems, ...snapshotItems]
  }, [workspaceId, chatId, snapshot, snapshots])
  const items = useMemo(
    () => (workspaceId === undefined ? [] : workspaceAsideItems(workspaceId, chatId, outputs ?? [], fromChat)),
    [workspaceId, chatId, outputs, fromChat],
  )
  const known = useMemo(() => [...items, ...fromChat.filter(({ kind }) => kind === 'file')], [items, fromChat])
  return {
    items,
    outputs: outputs ?? NONE,
    known,
    reading: beside !== undefined && library.status === 'loading',
    problem: library.status === 'failed' ? library.message : undefined,
    retry: library.status === 'failed' ? library.retry : undefined,
  }
}
