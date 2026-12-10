import { useEffect, useState } from 'react'

/**
 * How far a draft's file has got into the workspace its message goes to, where each is uploaded
 * as it is added: still to start, as while there is no workspace or no connection to send it
 * over (`waiting`); on its way, with how many of its bytes have been taken (`uploading`); there
 * (`uploaded`); or why it is not (`failed`), which trying again will not change where it is
 * `final`, as for a file that is too large.
 */
export type AttachmentUpload =
  | { status: 'waiting' }
  | { status: 'uploading'; sent: number }
  | { status: 'uploaded' }
  | { status: 'failed'; message: string; final?: true }

/**
 * The uploads of a draft's files, for a composer whose keeper uploads each as it is added rather
 * than as the message is sent: how far each has got, by the file, and what the keeper is told so
 * that it can start, stop and try them again.
 */
export type ComposerUploads = {
  of: ReadonlyMap<File, AttachmentUpload>
  /** These were added to the draft. */
  onAdd: (files: readonly File[]) => void
  /** These are no longer the draft's: taken off, or gone with its message. */
  onRemove: (files: readonly File[]) => void
  /** Try the one that failed again. */
  onRetry: (file: File) => void
}

export type ComposerAttachment = {
  id: string
  file: File
  /** How far it has got, where the draft's files are uploaded as they are added. */
  upload?: AttachmentUpload
}

// Only told apart within the page. Not `crypto.randomUUID()`, which a page that is not served
// securely does not have, such as the dev server opened from a phone by its address.
let attached = 0
const attach = (file: File): ComposerAttachment => ({ id: `attachment-${++attached}`, file })

const WAITING: AttachmentUpload = { status: 'waiting' }

/** Whether a file holds its draft: one still on its way up, or one that did not get there. */
export const holdsDraft = ({ upload }: ComposerAttachment) => upload !== undefined && upload.status !== 'uploaded'

/** Why a draft's files hold it, where one did not get there: what the first of those says. */
export const uploadProblem = (attachments: readonly ComposerAttachment[]) =>
  attachments.flatMap(({ upload }) => (upload?.status === 'failed' ? [upload.message] : []))[0]

/** What a draft's files are, said to whoever cannot see them: how many, and how many of them are not there yet. */
export const attachmentsLabel = (attachments: readonly ComposerAttachment[]) => {
  if (attachments.length === 0) return undefined
  const failed = attachments.filter(({ upload }) => upload?.status === 'failed').length
  const uploading = attachments.filter(holdsDraft).length - failed
  return [
    `${attachments.length} ${attachments.length === 1 ? 'file' : 'files'} attached`,
    ...(uploading > 0 ? [`${uploading} still uploading`] : []),
    ...(failed > 0 ? [`${failed} could not be uploaded`] : []),
  ].join(', ')
}

/**
 * Local draft files, starting with `initial`. Each card makes its own preview of its file. With
 * `uploads`, whoever uploads them is told as they come and go, and each says how far it has got.
 */
export const useComposerAttachments = (initial: readonly File[] = [], uploads?: ComposerUploads) => {
  const [files, setFiles] = useState<ComposerAttachment[]>(() => initial.map(attach))
  // What the draft opens with is told of as what is added to it is.
  useEffect(() => {
    if (initial.length > 0) uploads?.onAdd(initial)
  }, [])

  const addFiles = (added: FileList | File[]) => {
    const list = Array.from(added)
    setFiles((current) => [...current, ...list.map(attach)])
    uploads?.onAdd(list)
  }

  const removeAttachment = (id: string) => {
    const gone = files.find((item) => item.id === id)
    setFiles((current) => current.filter((item) => item.id !== id))
    // Unless the draft has the same file again, which is then still its.
    if (gone && !files.some((item) => item !== gone && item.file === gone.file)) uploads?.onRemove([gone.file])
  }

  const clearAttachments = () => {
    setFiles([])
    uploads?.onRemove(files.map(({ file }) => file))
  }

  const attachments = uploads ? files.map((item): ComposerAttachment => ({ ...item, upload: uploads.of.get(item.file) ?? WAITING })) : files
  return { attachments, addFiles, removeAttachment, clearAttachments }
}
