import { useSyncExternalStore } from 'react'
import { isUrlId } from '@gadgets/workshop-shared/api'

// A workspace goes by two names: its id, which the app keys everything by (listings, stored
// preferences, the user-level API), and its url id (WorkspaceMetadata.urlId), which its address
// shows and which a session that builds in it is told. An address may name it by either (see
// routes/workspace.$id.tsx). Which url id stands for which id is learned from the sessions the
// app opens, and kept, since it never changes: here for the page's life, and in local storage so
// that an address with a url id this browser has seen names its workspace before anything is
// opened.

const STORAGE_KEY_PREFIX = 'gadgets:workshop:workspaceUrlId:'

// Each name's other name, or undefined where storage holds none, once looked up.
const others = new Map<string, string | undefined>()
const listeners = new Set<() => void>()

function otherNameOf(name: string): string | undefined {
  if (!others.has(name)) {
    let stored: string | null = null
    try {
      stored = window.localStorage.getItem(STORAGE_KEY_PREFIX + name)
    } catch {
      // Without storage, what the page's own sessions say still holds.
    }
    others.set(name, stored ?? undefined)
  }
  return others.get(name)
}

/** Keeps that workspace `id` goes by `urlId`, as a session of it said. */
export function rememberWorkspaceUrlId(id: string, urlId: string): void {
  if (otherNameOf(id) === urlId && otherNameOf(urlId) === id) return
  others.set(id, urlId)
  others.set(urlId, id)
  try {
    window.localStorage.setItem(STORAGE_KEY_PREFIX + id, urlId)
    window.localStorage.setItem(STORAGE_KEY_PREFIX + urlId, id)
  } catch {
    // Kept for the page's life all the same.
  }
  for (const listener of listeners) listener()
}

/**
 * The id of the workspace `name` names: `name` itself unless it is a url id, then the id it is
 * known to stand for, if any is yet.
 */
export function workspaceIdOf(name: string): string | undefined {
  return isUrlId(name) ? otherNameOf(name) : name
}

/** What an address names workspace `id` by: its url id once that is known, else `id`. */
export function workspaceAddressOf(id: string): string {
  return isUrlId(id) ? id : otherNameOf(id) ?? id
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
