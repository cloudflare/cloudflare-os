import type { ChatAttachmentHandle, Overseer } from '@gadgets/workshop-shared/api'
import type { GitOid } from '@gadgets/workshop-shared/gatekeeper'

// The backend's limits on what a message carries: how many files (`canonicalizeChatAttachmentRefs`)
// and how large each can be (chat-attachment-validation.ts). There is none on all of them together.
// Checked here too, so nothing is uploaded only to be refused.
/** The most files a message carries. */
export const MAX_ATTACHMENTS = 5
const MAX_FILE_BYTES = 100 * 1024 * 1024

const megabytes = (bytes: number) => `${bytes / (1024 * 1024)} MB`

/** Why a message cannot carry as many files as it would. */
export const TOO_MANY_FILES = `A message can carry up to ${MAX_ATTACHMENTS} files.`

/** Why a message cannot carry `file`, where it is larger than a file can be. */
export const tooLarge = (file: File) => (file.size > MAX_FILE_BYTES ? `${file.name || 'A file'} is larger than ${megabytes(MAX_FILE_BYTES)}, the most a file can be.` : undefined)

/**
 * A file for a message to carry: one still to upload, or what uploading it into the workspace
 * made of it, where that was done as it was added to the draft (`DraftUploads`).
 */
export type Attachable = File | ChatAttachmentHandle

/** What a message carries of `file`, once it is in the workspace as the blob `oid`. */
export const attachmentOf = (file: File, oid: GitOid): ChatAttachmentHandle => ({
  oid,
  mimeType: file.type || 'application/octet-stream',
  name: file.name || undefined,
})

/** Throws, saying why, when `files` are more than one message can carry. */
export const assertAttachable = (files: readonly Attachable[]) => {
  if (files.length > MAX_ATTACHMENTS) throw new Error(TOO_MANY_FILES)
  for (const file of files) {
    const refusal = file instanceof File ? tooLarge(file) : undefined
    if (refusal) throw new Error(refusal)
  }
}

/**
 * Uploads files into the workspace, for a message to carry: what to send with it, or nothing when
 * there are no files. Those uploaded already go as they are. Throws, before uploading any, when
 * they are more than a message can carry. Each is streamed, so that no file is ever held whole at
 * either end.
 */
export const uploadAttachments = async (
  overseer: Pick<Overseer, 'uploadBlob'>,
  files: readonly Attachable[],
): Promise<ChatAttachmentHandle[] | undefined> => {
  if (!files.length) return undefined
  assertAttachable(files)
  return Promise.all(files.map(async (file) =>
    (file instanceof File ? attachmentOf(file, await overseer.uploadBlob({ stream: file.stream(), byteLength: file.size })) : file)))
}
