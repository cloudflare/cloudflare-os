import type { GitOid } from '@gadgets/workshop-shared/gatekeeper'
import type { AttachmentUpload } from '@/blocks/useComposerAttachments'
import { attachmentOf, MAX_ATTACHMENTS, TOO_MANY_FILES, tooLarge, type Attachable } from './uploadAttachments'

/** Uploads into a workspace, streamed, as its `Overseer.uploadBlob` does: the blob it is there. */
export type UploadBlob = (workspaceId: string, content: { stream: ReadableStream<Uint8Array>; byteLength: number }) => Promise<GitOid>

type Entry = {
  state: AttachmentUpload
  /** Calls off the upload under way. */
  abort?: AbortController
  /** What it is in the workspace, once it is there. */
  oid?: GitOid
  /** Turned away only for being one more than a message carries, which taking another off changes. */
  over?: true
  /** Turned away only because the workspace it would go into had no room for it, which another workspace may have. */
  noRoom?: true
}

/** Why the workspace a file would go into has no room for it, or nothing where it has (`storageRefusal`). */
export type RefusesFile = (file: File) => string | undefined

const WAITING: AttachmentUpload = { status: 'waiting' }
const UPLOADED: AttachmentUpload = { status: 'uploaded' }

// Why a file did not get there, as it is said under the draft and on the file's tile.
const failed = (file: File, error: unknown): AttachmentUpload => {
  const reason = error instanceof Error ? error.message : typeof error === 'string' ? error : ''
  return { status: 'failed', message: `Couldn’t upload ${file.name || 'the file'}${reason ? `: ${reason}` : '.'}` }
}

// How far along a file is said to be: by the hundredth, so that a large file tells its listeners
// a hundred times rather than once for each piece of it.
const hundredths = (sent: number, size: number) => (size > 0 ? Math.floor((sent * 100) / size) : 100)

// As much of a file as is handed over at once: small enough that how far a large one has got is
// said often, whatever size of piece the browser reads it in.
const PIECE_BYTES = 64 * 1024

/**
 * `file` as a stream for a workspace to read: a piece at a time, each read from the file only
 * when it is asked for, so that nothing is held that has not been taken, and `onTaken` told of
 * it as it is handed over. Calling it off (`signal`) fails the read at once.
 */
export const fileStream = (file: Blob, signal: AbortSignal, onTaken: (bytes: number) => void): ReadableStream<Uint8Array> => {
  const source = file.stream().getReader()
  let rest: Uint8Array = new Uint8Array(0)
  return new ReadableStream<Uint8Array>({
    start: (controller) => {
      const callOff = () => {
        controller.error(signal.reason)
        void source.cancel(signal.reason).catch(() => {})
      }
      if (signal.aborted) callOff()
      else signal.addEventListener('abort', callOff, { once: true })
    },
    pull: async (controller) => {
      while (rest.byteLength === 0) {
        const next = await source.read()
        // Called off meanwhile, which has said so already.
        if (signal.aborted) return
        if (next.done) return controller.close()
        rest = next.value
      }
      const piece = rest.subarray(0, PIECE_BYTES)
      rest = rest.subarray(piece.byteLength)
      controller.enqueue(piece)
      onTaken(piece.byteLength)
    },
    cancel: (reason) => source.cancel(reason),
    // Nothing is read ahead of what is asked for.
  }, { highWaterMark: 0 })
}

/**
 * The files of one draft, on their way into the workspace its message will go to. Each starts as
 * it is added, rather than when the message is sent, and says how far it has got; one taken off
 * the draft is called off, so that the workspace is not sent the rest of it for nothing. A file
 * waits while there is nowhere to send it: no workspace yet (`into`), or no connection (`hold`).
 * A blob is only in the workspace it was uploaded into, so when that changes every file starts
 * over in the new one.
 *
 * A file a message could not carry is not uploaded at all: one that is too large, any past as
 * many as a message takes, and one the workspace says it has no room for (`refuses`), which is
 * asked as the file is added, so that it is not sent only to be refused. Observable through
 * `subscribe`/`getSnapshot` (for `useSyncExternalStore`).
 */
export class DraftUploads {
  #entries = new Map<File, Entry>()
  #listeners = new Set<() => void>()
  #snapshot: ReadonlyMap<File, AttachmentUpload> = new Map()
  #workspaceId: string | undefined
  #held = false

  constructor(private readonly upload: UploadBlob, private readonly refuses?: RefusesFile) {}

  subscribe = (listener: () => void) => {
    this.#listeners.add(listener)
    return () => void this.#listeners.delete(listener)
  }

  getSnapshot = () => this.#snapshot

  /** The workspace the files go into: none, until there is one. Another than they were going into starts each over there. */
  into(workspaceId: string | undefined) {
    if (workspaceId === this.#workspaceId) return
    this.#workspaceId = workspaceId
    // Counted again in the draft's order: one the last workspace had no room for did not count
    // against how many a message carries, and may have room here.
    let carried = 0
    for (const [file, entry] of this.#entries) {
      // What is too large for any message stays turned away.
      if (entry.state.status === 'failed' && entry.state.final && !entry.noRoom && !entry.over) continue
      entry.abort?.abort()
      if (carried >= MAX_ATTACHMENTS) {
        this.#entries.set(file, { state: { status: 'failed', message: TOO_MANY_FILES, final: true }, over: true })
        continue
      }
      // This one may have the room the last had not, or not have it.
      const next = this.#admitted(file)
      this.#entries.set(file, next)
      if (!next.noRoom) carried += 1
    }
    this.#startWaiting()
  }

  /** Holds every upload while there is no connection to send it over, and starts those that waited once there is again. */
  hold(held: boolean) {
    if (held === this.#held) return
    this.#held = held
    if (!held) return this.#startWaiting()
    for (const [file, entry] of this.#entries) {
      if (entry.state.status !== 'uploading') continue
      entry.abort?.abort()
      this.#entries.set(file, { state: WAITING })
    }
    this.#publish()
  }

  /** Files were added to the draft: each starts on its way, unless a message could not carry it. One it has already is left as it is. */
  add(files: readonly File[]) {
    for (const file of files) {
      if (this.#entries.has(file)) continue
      const large = tooLarge(file)
      if (large) this.#entries.set(file, { state: { status: 'failed', message: large, final: true } })
      else if (this.#carried() >= MAX_ATTACHMENTS) this.#entries.set(file, { state: { status: 'failed', message: TOO_MANY_FILES, final: true }, over: true })
      else this.#entries.set(file, this.#admitted(file))
    }
    this.#startWaiting()
  }

  /** Files are no longer the draft's: one still on its way is called off, and what was uploaded is forgotten. */
  remove(files: readonly File[]) {
    for (const file of files) {
      this.#entries.get(file)?.abort?.abort()
      this.#entries.delete(file)
    }
    // One turned away for being one too many has room now.
    for (const [file, entry] of this.#entries) {
      if (entry.over && this.#carried() < MAX_ATTACHMENTS) this.#entries.set(file, this.#admitted(file))
    }
    this.#startWaiting()
  }

  /** Tries a file that failed again, unless trying again could not help. */
  retry(file: File) {
    const entry = this.#entries.get(file)
    if (entry?.state.status !== 'failed' || entry.state.final) return
    this.#entries.set(file, { state: WAITING })
    this.#startWaiting()
  }

  /** Every file that waits has failed, for `error`: as when the workspace it would go into could not be made. */
  refuse(error: unknown) {
    for (const [file, entry] of this.#entries) {
      if (entry.state.status === 'waiting') this.#entries.set(file, { state: failed(file, error) })
    }
    this.#publish()
  }

  /**
   * What a message is given to carry `files`: each as it is in the workspace, where it is there,
   * and the file itself otherwise, for whoever sends the message to upload.
   */
  attachable(files: readonly File[]): Attachable[] {
    return files.map((file) => {
      const oid = this.#entries.get(file)?.oid
      return oid === undefined ? file : attachmentOf(file, oid)
    })
  }

  /** Calls off every upload and forgets the files, as when the draft's page goes. */
  stop() {
    for (const entry of this.#entries.values()) entry.abort?.abort()
    this.#entries.clear()
    this.#publish()
  }

  // A file a message can carry, as it starts: waiting to go up, unless the workspace has no room for it.
  #admitted(file: File): Entry {
    const noRoom = this.refuses?.(file)
    return noRoom ? { state: { status: 'failed', message: noRoom, final: true }, noRoom: true } : { state: WAITING }
  }

  // How many of the files a message would carry: all but those it could not.
  #carried() {
    return [...this.#entries.values()].filter(({ state }) => !(state.status === 'failed' && state.final)).length
  }

  #startWaiting() {
    const workspaceId = this.#workspaceId
    if (workspaceId !== undefined && !this.#held) {
      for (const [file, entry] of this.#entries) {
        if (entry.state.status === 'waiting') this.#start(workspaceId, file)
      }
    }
    this.#publish()
  }

  #start(workspaceId: string, file: File) {
    const abort = new AbortController()
    const entry: Entry = { state: { status: 'uploading', sent: 0 }, abort }
    this.#entries.set(file, entry)
    // Whether this is still the upload the file is on, which it is not once it was taken off,
    // tried again or sent somewhere else.
    const current = () => this.#entries.get(file) === entry
    let sent = 0
    // Streamed, so that no file is held whole at either end, and counted as the workspace takes
    // it: the connection reads a stream no faster than it sends it. Calling the stream off fails
    // the call, and the workspace then stores no blob.
    const stream = fileStream(file, abort.signal, (bytes) => {
      const before = hundredths(sent, file.size)
      sent += bytes
      if (!current() || hundredths(sent, file.size) === before) return
      entry.state = { status: 'uploading', sent }
      this.#publish()
    })
    const settle = (state: AttachmentUpload, oid?: GitOid) => {
      if (!current()) return
      this.#entries.set(file, { state, oid })
      this.#publish()
    }
    // Called through a promise, so that an uploader that throws is one that failed.
    void Promise.resolve({ stream, byteLength: file.size })
      .then((content) => this.upload(workspaceId, content))
      .then((oid) => settle(UPLOADED, oid), (error: unknown) => settle(failed(file, error)))
  }

  #publish() {
    this.#snapshot = new Map([...this.#entries].map(([file, { state }]) => [file, state]))
    for (const listener of this.#listeners) listener()
  }
}
