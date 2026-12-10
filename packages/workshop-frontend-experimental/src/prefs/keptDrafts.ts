import { isRecord, stored } from './stored'

// Each draft is under a key of its own, so that keeping one as it is written reads no other.
// The old app forgets them by this prefix as it signs out (its `forgetNextUiDrafts`), which must say the same.
const PREFIX = 'workshop-app:draft:'

/** The most drafts kept at once: one more, and the one kept longest ago goes. */
export const MAX_KEPT_DRAFTS = 20

/** The longest a draft is kept at, as the JSON it is kept as. A longer one is not kept, rather than kept in part. */
export const MAX_KEPT_DRAFT_LENGTH = 50_000

// A draft, when it was kept, and by which page.
type Kept = { at: number; by?: string; draft: unknown }

// This page, by a name made up as it loads, which tells a draft it kept from one another tab did.
const PAGE = Math.random().toString(36).slice(2)

const parse = (value: unknown): Kept | undefined =>
  isRecord(value) && typeof value.at === 'number' && value.draft !== undefined
    ? { at: value.at, draft: value.draft, ...(typeof value.by === 'string' && { by: value.by }) }
    : undefined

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

// Signing out has begun on this page (`endKeptDrafts`), and no one has signed in on it since;
// and whether the page is then sure to go, so that it keeps nothing more at all.
let signingOut = false
let leaving = false

// Whether it was kept: not where there is no storage, or no room in it.
const put = (storageKey: string, value: Kept) => {
  try {
    localStorage.setItem(storageKey, JSON.stringify(value))
    return true
  } catch {
    return false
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
 * Which keeping of the draft under `key` is there now, which tells it from one kept there since
 * (what `writeKeptDraft` gave for it): for whoever reads a draft and may later forget it
 * (`forgetKeptDraftIf`). Undefined where none is kept.
 */
export const keptDraftRevision = (key: string): number | undefined => kept(PREFIX + key).read()?.at

/**
 * Whether what is under `key` is this page's to write over without having read it: a draft this
 * page kept itself, or none. Not one kept by another page since, as in another tab, which would
 * lose what was written there. Nor anything once signing out has begun here (`endKeptDrafts`):
 * what is put back in a draft then, with no one writing it, is not kept again.
 */
export const keptDraftIsOwn = (key: string): boolean => {
  if (signingOut) return false
  const there = kept(PREFIX + key).read()
  return there === undefined || there.by === PAGE
}

/**
 * Keeps `draft`, which is JSON, under `key`, in place of what was kept there; or nothing, for
 * `undefined` and for one longer than is kept (`MAX_KEPT_DRAFT_LENGTH`). No more than
 * `MAX_KEPT_DRAFTS` are kept: those kept longest ago go first. Gives which keeping this is
 * (`keptDraftRevision`), or nothing where it kept none.
 */
export const writeKeptDraft = (key: string, draft: unknown, now = Date.now()): number | undefined => {
  if (leaving) return undefined
  if (draft === undefined || JSON.stringify(draft).length > MAX_KEPT_DRAFT_LENGTH) {
    remove(PREFIX + key)
    return undefined
  }
  if (!put(PREFIX + key, { at: now, by: PAGE, draft })) return undefined
  const keys = storageKeys()
  if (keys.length > MAX_KEPT_DRAFTS) {
    // One that cannot be read goes before any that can.
    const oldestFirst = keys.map((storageKey) => ({ storageKey, at: kept(storageKey).read()?.at ?? -Infinity })).toSorted((a, b) => a.at - b.at)
    for (const { storageKey } of oldestFirst.slice(0, keys.length - MAX_KEPT_DRAFTS)) remove(storageKey)
  }
  return now
}

/**
 * Forgets the draft kept under `key` if it is still the keeping `revision` says (what
 * `keptDraftRevision` or `writeKeptDraft` gave): for whoever read or kept it and is no longer
 * there to write over it, as a composer that went while its message was on its way is not. One
 * kept under the key since, as from another tab, stays. Which keeping it is, not what the draft
 * says, is what is compared: a draft read back and written out again need not come out the same.
 */
export const forgetKeptDraftIf = (key: string, revision: number | undefined) => {
  if (revision !== undefined && keptDraftRevision(key) === revision) remove(PREFIX + key)
}

/** Forgets every draft kept on this device, whoever wrote it. */
export const forgetKeptDrafts = () => storageKeys().forEach(remove)

/**
 * Forgets every draft kept on this device, for signing out. The page is still up for a moment,
 * and what a composer on it keeps meanwhile would outlast the sign-out: a message that did not
 * go, given back to a new composer, or a draft changed by something that was only read now, as
 * the format it starts with. So where the page is sure to go (`sureToLeave`), it keeps nothing
 * more at all. Where it may yet stay, as when the browser asks before leaving and is told to
 * stay, what is written in a draft is kept as ever, and only what is put back with no one
 * writing it is not (`keptDraftIsOwn`).
 */
export const endKeptDrafts = (sureToLeave: boolean) => {
  signingOut = true
  leaving = sureToLeave
  forgetKeptDrafts()
}

/**
 * The page may stay after all, where signing out had it sure to go (`endKeptDrafts`): what is
 * written in it is kept again. Nothing is forgotten by this, as signing out has done that, and
 * another tab may have kept a draft of its own since.
 */
export const keepWrittenDraftsAgain = () => {
  leaving = false
}

/** Someone has signed in on this page, after signing out had begun on it: its drafts are theirs to have back, as on any page. */
export const resumeKeptDrafts = () => {
  signingOut = false
  leaving = false
}
