import { WORKSPACE_FILE_QUOTA_BYTES, WORKSPACE_STORAGE_LIMIT_BYTES, WORKSPACE_TURN_QUOTA_BYTES } from '@gadgets/workshop-shared/api'

/**
 * How far a workspace's storage has filled, by what it refuses from there: nothing yet, new files
 * over 1 MB (`WORKSPACE_FILE_QUOTA_BYTES`), or agent turns too (`WORKSPACE_TURN_QUOTA_BYTES`).
 */
export type StorageLevel = 'filling' | 'nearlyFull' | 'full'

/** What to tell someone about a workspace's storage once it is filling up. */
export type StorageNotice = {
  level: StorageLevel
  /** How much of what the workspace can store it does, from 0 to 1. */
  fraction: number
  /** The same in words, as the workspace's own refusals say it: "7.4 of 10 GB used". */
  used: string
  /** What it has come to, in a few words. */
  title: string
  /** What no longer works there, and what to do about it. */
  description: string
}

const gigabytes = (bytes: number) => bytes / 1e9

/** How much of its storage a workspace uses, as the workspace words it: "7.4 of 10 GB used". */
export const storageUsed = (storageBytes: number) =>
  `${gigabytes(storageBytes).toFixed(1)} of ${gigabytes(WORKSPACE_STORAGE_LIMIT_BYTES)} GB used`

// Nothing frees a workspace's storage yet, so the way on is another workspace.
const ELSEWHERE = 'use another workspace'

/**
 * What to say of a workspace that stores `storageBytes`, which it reports only once it is filling
 * up (`WorkspaceMetadata.storageBytes`): how full it is, what has stopped working as it filled,
 * and the way on.
 */
export const storageNotice = (storageBytes: number): StorageNotice => {
  const measure = { fraction: Math.min(1, Math.max(0, storageBytes / WORKSPACE_STORAGE_LIMIT_BYTES)), used: storageUsed(storageBytes) }
  if (storageBytes >= WORKSPACE_TURN_QUOTA_BYTES) {
    return {
      ...measure,
      level: 'full',
      title: 'Storage is full',
      description: `Agents can’t run in this workspace, and it can’t store new files over 1 MB. To keep working, ${ELSEWHERE}.`,
    }
  }
  if (storageBytes >= WORKSPACE_FILE_QUOTA_BYTES) {
    return {
      ...measure,
      level: 'nearlyFull',
      title: 'Storage is nearly full',
      description: `This workspace can’t store new files over 1 MB, such as attachments. To keep working with large files, ${ELSEWHERE}.`,
    }
  }
  return {
    ...measure,
    level: 'filling',
    title: 'Storage is filling up',
    description: `This workspace stores new files over 1 MB only while it stays within ${gigabytes(WORKSPACE_FILE_QUOTA_BYTES)} GB.`,
  }
}

/** From this size a new file counts against the workspace's room (1 MiB); a smaller one is always stored. */
const LARGE_FILE_BYTES = 1024 * 1024

/**
 * Why the workspace has no room for `files`, said plainly, so that none is uploaded only to be
 * refused; nothing where it takes them all, or has not said how much it stores. It refuses a new
 * file over 1 MiB that would take it past `WORKSPACE_FILE_QUOTA_BYTES`. What it last said it
 * stores is never more than it does, as nothing frees its storage, so a file refused here would
 * be refused there; one it refuses that is let through here fails with the workspace's own words.
 */
export const storageRefusal = (storageBytes: number | undefined, files: readonly Pick<File, 'name' | 'size'>[]): string | undefined => {
  if (storageBytes === undefined) return undefined
  const refused = files.filter(({ size }) => size > LARGE_FILE_BYTES && storageBytes + size > WORKSPACE_FILE_QUOTA_BYTES)
  if (refused.length === 0) return undefined
  const [first] = refused
  const what = refused.length > 1 ? `${refused.length} of these files` : first.name || 'this file'
  // Without them the message goes, unless the workspace is so full that no agent would answer it.
  return storageBytes >= WORKSPACE_TURN_QUOTA_BYTES
    ? `There isn’t room in this workspace for ${what}: its storage is full (${storageUsed(storageBytes)}). To keep working, ${ELSEWHERE}.`
    : `There isn’t room in this workspace for ${what}: its storage is nearly full (${storageUsed(storageBytes)}). Send your message without ${refused.length > 1 ? 'them' : 'it'}, or ${ELSEWHERE}.`
}
