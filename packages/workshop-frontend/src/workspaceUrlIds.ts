import { useSyncExternalStore } from 'react'
import { isUrlId } from '@gadgets/workshop-shared/api'

// A workspace goes by two names: its id, which the app keys everything by (listings, stored
// preferences, the user-level API), and its url id (WorkspaceMetadata.urlId), which its address
// shows and which a session that builds in it is told. An address may name it by either (see
// routes/workspace.$id.tsx). Which url id stands for which id is learned from the sessions the
// app opens, and kept, since it never changes: here for the page's life, and in local storage so
// that an address with a url id this browser has seen names its workspace before anything is
// opened.
//
// Kept where and as the new design keeps it (workshop-frontend-experimental's
// workspaces/workspaceUrlIds.ts), which must say the same: the two UIs are one app at one origin,
// so what either learns the other knows, and signing out of either forgets it.
const STORAGE_KEY = 'workshop-app:workspace-url-ids'
// The sign-in token both UIs keep (useAuth.ts): another tab taking it away has signed out.
const TOKEN_KEY = 'authToken'

// The most kept between visits: one more, and the one learned longest ago goes, to be learned again.
const MOST_KEPT = 500

// Each workspace's id by its url id, in the order they were learned, and the other way round.
type Known = { ids: Map<string, string>; urlIds: Map<string, string> }
let known: Known | undefined
const listeners = new Set<() => void>()
// Set by signing out, here (forgetWorkspaceUrlIds()) or in another tab, until a session is
// confirmed on this page again (resumeWorkspaceUrlIds()): the outgoing account's sessions, still
// open in a tab left open, would otherwise keep telling it, and through it the browser, what was
// just forgotten.
let signedOut = false

// What the browser kept: a record of ids by url id, or nothing where it holds anything else.
function readStored(): Map<string, string> {
  try {
    const raw = window.localStorage.getItem(STORAGE_KEY)
    const value: unknown = raw === null ? null : JSON.parse(raw)
    if (typeof value === 'object' && value !== null && !Array.isArray(value)) {
      const entries = Object.entries(value)
      if (entries.every(([urlId, id]) => isUrlId(urlId) && typeof id === 'string' && id !== '')) {
        return new Map(entries as [string, string][])
      }
    }
  } catch {
    // Without storage, what the page's own sessions say still holds.
  }
  return new Map()
}

// Read from the browser's storage the first time any is asked for, and kept in step with it from
// then: from here, and from another tab, so that a record written out whole never brings back
// what another tab took out of it.
function all(): Known {
  if (known) return known
  const ids = readStored()
  known = { ids, urlIds: new Map([...ids].map(([urlId, id]) => [id, urlId])) }
  return known
}

function changed(): void {
  for (const listener of listeners) listener()
}

if (typeof window !== 'undefined') {
  window.addEventListener('storage', (event) => {
    // Another tab signing out takes away the url ids, and the token where there is one (behind
    // Cloudflare Access there is none), whichever UI it shows.
    if (event.key === null || (event.newValue === null && (event.key === STORAGE_KEY || event.key === TOKEN_KEY))) {
      signedOut = true
    }
    if (event.key !== null && event.key !== STORAGE_KEY) return
    known = undefined
    changed()
  })
}

/**
 * Keeps that workspace `id` goes by `urlId`, as a session of it said. Nothing for what is no url
 * id, or after signing out.
 */
export function rememberWorkspaceUrlId(id: string, urlId: string): void {
  const { ids, urlIds } = all()
  if (signedOut || !isUrlId(urlId) || isUrlId(id) || ids.get(urlId) === id) return
  // Neither changes for a workspace's life, but one that somehow did leaves nothing of the old behind.
  const named = ids.get(urlId)
  if (named !== undefined) urlIds.delete(named)
  const was = urlIds.get(id)
  if (was !== undefined) ids.delete(was)
  ids.set(urlId, id)
  urlIds.set(id, urlId)
  for (const [oldest, oldestId] of ids) {
    if (ids.size <= MOST_KEPT) break
    ids.delete(oldest)
    urlIds.delete(oldestId)
  }
  try {
    window.localStorage.setItem(STORAGE_KEY, JSON.stringify(Object.fromEntries(ids)))
  } catch {
    // Kept for the page's life all the same.
  }
  changed()
}

/**
 * Forgets every url id this browser learned, from storage and from the page, for signing out:
 * they were told to the account signing out, and the page stays up for whoever signs in next.
 * None is learned again until a session is confirmed here (resumeWorkspaceUrlIds()).
 */
export function forgetWorkspaceUrlIds(): void {
  signedOut = true
  known = { ids: new Map(), urlIds: new Map() }
  try {
    window.localStorage.removeItem(STORAGE_KEY)
  } catch {
    // Nothing was kept.
  }
  changed()
}

/**
 * A session is confirmed on this page (useAuth()'s whoami): url ids are learned again after a
 * sign-out, here or in another tab, stopped it.
 */
export function resumeWorkspaceUrlIds(): void {
  signedOut = false
}

/**
 * The id of the workspace `name` names: `name` itself unless it is a url id, then the id it is
 * known to stand for, if any is yet.
 */
export function workspaceIdOf(name: string): string | undefined {
  return isUrlId(name) ? all().ids.get(name) : name
}

/** What an address names workspace `id` by: its url id once that is known, else `id`. */
export function workspaceAddressOf(id: string): string {
  return isUrlId(id) ? id : all().urlIds.get(id) ?? id
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener)
  return () => listeners.delete(listener)
}

/** workspaceIdOf(name), kept current as url ids are learned. */
export function useWorkspaceId(name: string | undefined): string | undefined {
  return useSyncExternalStore(subscribe, () => name === undefined ? undefined : workspaceIdOf(name))
}

/** workspaceAddressOf(id), kept current likewise. */
export function useWorkspaceAddress(id: string | undefined): string | undefined {
  return useSyncExternalStore(subscribe, () => id === undefined ? undefined : workspaceAddressOf(id))
}
