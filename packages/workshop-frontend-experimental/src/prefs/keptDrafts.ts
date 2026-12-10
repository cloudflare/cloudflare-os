import { isRecord, stored } from './stored'

// Each draft is under a key of its own, so that keeping one as it is written reads no other.
// The old app forgets them by this prefix as it signs out (its `forgetNextUiDrafts`), which must say the same.
const PREFIX = 'workshop-app:draft:'

/** The most drafts kept at once: one more, and the one kept longest ago goes. */
export const MAX_KEPT_DRAFTS = 20

/** The longest a draft is kept at, as the JSON it is kept as. A longer one is not kept, rather than kept in part. */
export const MAX_KEPT_DRAFT_LENGTH = 50_000

// A draft, and when it was kept.
type Kept = { at: number; draft: unknown }

const parse = (value: unknown): Kept | undefined =>
  isRecord(value) && typeof value.at === 'number' && value.draft !== undefined ? { at: value.at, draft: value.draft } : undefined

const kept = (storageKey: string) => stored<Kept | undefined>(storageKey, parse, undefined)

// Every draft's key in the browser's storage. None, where there is no storage.
const storageKeys = (): string[] => {
  try {
    return Array.from({ length: localStorage.length }, (_, index) => localStorage.key(index)).filter((key): key is string => key?.startsWith(PREFIX) === true)
  } catch {
    return []
  }
}

const remove = (storageKey: string) => {
  try {
    localStorage.removeItem(storageKey)
  } catch {
    // Nothing was kept.
  }
}

/** Where a chat's draft is kept: its writer's own, by the chat. */
export const chatDraftKey = (userId: string, workspaceId: string, chatId: number) => `${userId}/chat/${workspaceId}/${chatId}`

/** Where the draft of a chat that is still to start is kept: its writer's own, wherever it starts. */
export const newChatDraftKey = (userId: string) => `${userId}/new`

/**
 * What is kept of the draft written under `key` on this device, for a reload to have it back: as
 * it was given to `writeKeptDraft`, if this app wrote it. Whoever knows what a draft is reads it
 * as anything, since anything may be there.
 */
export const readKeptDraft = (key: string): unknown => kept(PREFIX + key).read()?.draft

/**
 * Keeps `draft`, which is JSON, under `key`, in place of what was kept there; or nothing, for
 * `undefined` and for one longer than is kept (`MAX_KEPT_DRAFT_LENGTH`). No more than
 * `MAX_KEPT_DRAFTS` are kept: those kept longest ago go first.
 */
export const writeKeptDraft = (key: string, draft: unknown, now = Date.now()) => {
  if (draft === undefined || JSON.stringify(draft).length > MAX_KEPT_DRAFT_LENGTH) return remove(PREFIX + key)
  kept(PREFIX + key).write({ at: now, draft })
  const keys = storageKeys()
  if (keys.length <= MAX_KEPT_DRAFTS) return
  // One that cannot be read goes before any that can.
  const oldestFirst = keys.map((storageKey) => ({ storageKey, at: kept(storageKey).read()?.at ?? -Infinity })).toSorted((a, b) => a.at - b.at)
  for (const { storageKey } of oldestFirst.slice(0, keys.length - MAX_KEPT_DRAFTS)) remove(storageKey)
}

/**
 * Forgets the draft kept under `key` if it is still `draft`, as it was given to `writeKeptDraft`:
 * for whoever kept it and is no longer there to write over it, as a composer that went while its
 * message was on its way is not. One written under the key since, as from another tab, stays.
 */
export const forgetKeptDraftIf = (key: string, draft: unknown) => {
  if (JSON.stringify(readKeptDraft(key)) === JSON.stringify(draft)) remove(PREFIX + key)
}

/** Forgets every draft kept on this device, whoever wrote it. */
export const forgetKeptDrafts = () => storageKeys().forEach(remove)
