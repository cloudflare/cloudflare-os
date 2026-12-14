import { useEffect, useMemo, useState, useSyncExternalStore } from 'react'
import type { ComposerUploads } from '@/blocks/useComposerAttachments'
import { useHandler } from '@/hooks/useHandler'
import { useApi } from '@/rpc/ApiContext'
import { useConnectionNotice } from '@/rpc/ConnectionNoticeContext'
import { storageRefusal } from '@/workspaces/workspaceStorage'
import { DraftUploads, type UploadBlob } from './DraftUploads'
import type { Attachable } from './uploadAttachments'

/** A draft's uploads, for its composer, and what its message is then given to carry. */
export type DraftUploading = {
  composer: ComposerUploads
  /** What to send for `files`: each as it is in the workspace, where it is there (`DraftUploads.attachable`). */
  attachable: (files: readonly File[]) => Attachable[]
}

/**
 * Uploads a draft's files into the workspace its message goes to as they are added to it
 * (`DraftUploads`), for as long as the draft's page is there: each says how far it has got in the
 * composer, where it can be called off, and one that failed can be tried again. Where the
 * workspace is still to be made (`ensureWorkspace`), it is made for the first file, as it is for
 * the first connection, and one chosen in its place is where the files go instead. Nothing is
 * sent over a lost connection: the files wait, and start again once it is back. A file the
 * workspace has no room for, by what it last said it stores (`storageBytes`, see
 * `storageRefusal`), is not sent at all, and says why. Undefined where there is neither a
 * workspace nor a way to make one, which leaves the files to whoever sends the message.
 */
export const useDraftUploads = (workspaceId: string | undefined, ensureWorkspace?: () => Promise<void>, storageBytes?: number): DraftUploading | undefined => {
  const { api, reconnecting } = useApi()
  const notice = useConnectionNotice()
  // Each over a hold of its own on the workspace, on the connection there is by then.
  const upload = useHandler(async (id: string, content: Parameters<UploadBlob>[1]) => {
    // Disposed by hand: `using` is not lowered for every browser this runs in, and Safari cannot parse it.
    const overseer = api.openWorkspace(id)
    try {
      return await overseer.uploadBlob(content)
    } finally {
      overseer[Symbol.dispose]()
    }
  })
  // Asked as each file is added, of what the workspace says it stores by then.
  const refuses = useHandler((file: File) => storageRefusal(storageBytes, [file]))
  const [uploads] = useState(() => new DraftUploads(upload, refuses))
  const states = useSyncExternalStore(uploads.subscribe, uploads.getSnapshot)
  useEffect(() => uploads.into(workspaceId), [uploads, workspaceId])
  useEffect(() => uploads.hold(reconnecting), [uploads, reconnecting])
  useEffect(() => () => uploads.stop(), [uploads])

  // Files with nowhere to go have the workspace made for them, once there is a connection to
  // ask over; one that could not be made is why they did not go up, until they are tried again.
  const stranded = workspaceId === undefined && !reconnecting && [...states.values()].some(({ status }) => status === 'waiting')
  const makeWorkspace = useHandler(() => ensureWorkspace?.().catch((error: unknown) => uploads.refuse(error)))
  useEffect(() => {
    if (stranded) void makeWorkspace()
  }, [stranded, makeWorkspace])

  const composer = useMemo((): ComposerUploads => ({
    of: states,
    onAdd: (files) => uploads.add(files),
    onRemove: (files) => uploads.remove(files),
    onRetry: (file) => {
      if (!notice?.blocked()) uploads.retry(file)
    },
  }), [states, uploads, notice])
  const [attachable] = useState(() => (files: readonly File[]) => uploads.attachable(files))
  return workspaceId === undefined && !ensureWorkspace ? undefined : { composer, attachable }
}
