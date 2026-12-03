import type { ChatAttachmentRef, Overseer } from '@gadgets/workshop-shared/api'

/**
 * The bytes of a file sent in a chat. One with a blob (`oid`) is read as a stream
 * (`Overseer.readBlob`), piece by piece into its place, so that it is held once and is no larger
 * than one message can be; one from before files had blobs comes whole
 * (`getChatAttachmentContent`, which refuses a large one). `signal` stops a read nobody waits for.
 */
export const readAttachment = async (
  overseer: Pick<Overseer, 'readBlob' | 'getChatAttachmentContent'>,
  chatId: number,
  { id, oid, size }: Pick<ChatAttachmentRef, 'id' | 'oid' | 'size'>,
  signal?: AbortSignal,
): Promise<Uint8Array> => {
  if (oid === undefined) return overseer.getChatAttachmentContent(chatId, id)
  const reader = (await overseer.readBlob(oid)).getReader()
  const cancel = () => void reader.cancel(signal?.reason).catch(() => {})
  if (signal?.aborted) {
    cancel()
    signal.throwIfAborted()
  }
  signal?.addEventListener('abort', cancel, { once: true })
  const bytes = new Uint8Array(size)
  let length = 0
  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      if (length + value.byteLength > size) {
        cancel()
        throw new Error('The file is larger than its message says.')
      }
      bytes.set(value, length)
      length += value.byteLength
    }
  } finally {
    signal?.removeEventListener('abort', cancel)
  }
  signal?.throwIfAborted()
  if (length < size) throw new Error('The file is smaller than its message says.')
  return bytes
}
