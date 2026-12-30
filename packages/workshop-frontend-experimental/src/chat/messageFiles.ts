import type { ChatEmbeds, Overseer } from '@gadgets/workshop-shared/api'
import { previewOf } from '@/aside/filePreview'
import type { MessageFiles } from '@/blocks/AssistantMessage'
import { saveStream } from '@/files/saveStream'

/**
 * The largest image a reply's Markdown is shown with, as it is read only because it scrolled near:
 * one larger is not read further, and is only described. A file linked to is downloaded whatever
 * its size, as only a click reads it.
 */
const IMAGE_MOST_BYTES = 16 * 1024 * 1024

/** A file's name, from its `worktree://` URL as Markdown has it (encoded). */
const fileNameOf = (source: string) => {
  const last = source.slice(source.lastIndexOf('/') + 1)
  try {
    return decodeURIComponent(last) || 'file'
  } catch {
    return last || 'file'
  }
}

/** All of `stream`, unless it is more than `most` bytes, which is not read further. */
const readAtMost = async (stream: ReadableStream<Uint8Array>, most: number, signal: AbortSignal) => {
  const reader = stream.getReader()
  const cancel = () => void reader.cancel(signal.reason).catch(() => {})
  signal.addEventListener('abort', cancel, { once: true })
  const pieces: Uint8Array[] = []
  let length = 0
  try {
    for (;;) {
      signal.throwIfAborted()
      const { done, value } = await reader.read()
      if (done) break
      length += value.byteLength
      if (length > most) {
        cancel()
        throw new Error('The image is too large to show.')
      }
      pieces.push(value)
    }
  } finally {
    signal.removeEventListener('abort', cancel)
  }
  signal.throwIfAborted()
  const bytes = new Uint8Array(length)
  let at = 0
  for (const piece of pieces) {
    bytes.set(piece, at)
    at += piece.byteLength
  }
  return bytes
}

/**
 * What a reply can read of the files it refers to by `worktree://`: only those the workspace pinned
 * in it as it was written (`AiChatMessage.embeds`), each as the blob it was then, and never the
 * path as it is now, which another reply may have changed. A view the reply drew reads the same
 * ones, whole (`read`), whichever of them its code names. `overseer` gives the workspace's
 * connection as it is at each read, none while it cannot be reached.
 */
export const messageFiles = (embeds: ChatEmbeds, overseer: () => Pick<Overseer, 'readBlob'> | undefined): MessageFiles => {
  // Only the reply's own keys: what it was given is a record from the server, not a lookup of any name.
  const oidOf = (source: string) => (Object.hasOwn(embeds, source) ? embeds[source] ?? undefined : undefined)
  const open = async (source: string) => {
    const oid = oidOf(source)
    if (!oid) throw new Error('This file isn’t available.')
    const connection = overseer()
    if (!connection) throw new Error('The workspace can’t be reached right now.')
    return connection.readBlob(oid)
  }
  return {
    has: (source) => oidOf(source) !== undefined,
    onDownload: (source) => {
      const name = fileNameOf(source)
      // Offered in the browser's save window as plain bytes, under its extension.
      const extension = /\.[^.]+$/.exec(name)?.[0]
      return saveStream(() => open(source), name, extension ? { description: 'File', contentType: 'application/octet-stream', extension } : undefined)
    },
    loadImage: async (source, signal) => {
      const stream = await open(source)
      if (signal.aborted) {
        await stream.cancel(signal.reason).catch(() => {})
        signal.throwIfAborted()
      }
      const content = await readAtMost(stream, IMAGE_MOST_BYTES, signal)
      // What it is shown as is what its bytes say, never its name alone (`previewOf`).
      const preview = previewOf({ name: fileNameOf(source), mimeType: '' }, content)
      return preview.kind === 'image' ? { content, type: preview.type } : undefined
    },
    read: async (source) => {
      const oid = source.startsWith('worktree://') ? oidOf(source) : undefined
      // Named, as a view may read several, and it is the view's code that is told.
      if (!oid) throw new Error(`File unavailable: ${source}`)
      const connection = overseer()
      if (!connection) throw new Error('The workspace can’t be reached right now.')
      return { oid, stream: await connection.readBlob(oid) }
    },
  }
}
