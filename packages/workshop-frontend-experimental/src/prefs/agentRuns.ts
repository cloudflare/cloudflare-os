import { useSyncExternalStore } from 'react'
import { watched } from './watched'

// The most that are remembered: past it the oldest go.
const KEPT = 500

const parse = (value: unknown): string[] | undefined => (Array.isArray(value) && value.every((key) => typeof key === 'string') ? value : undefined)
const store = watched<string[]>('workshop-app:agent-runs', parse, [])

/** `known` with `keys` after them, each once, the oldest dropped past `kept`; `known` itself where it has them all. */
export const withAgentRuns = (known: readonly string[], keys: readonly string[], kept = KEPT): readonly string[] => {
  const have = new Set(known)
  const fresh = [...new Set(keys)].filter((key) => !have.has(key))
  return fresh.length === 0 ? known : [...known, ...fresh].slice(-kept)
}

// Kept, so that what is read is the same object until it changes.
let snapshot: ReadonlySet<string> = new Set(store.read())
store.subscribe(() => {
  snapshot = new Set(store.read())
})

/**
 * The chats known on this device to be agents' runs, by `workspaceId:chatId`. The account's
 * recent chats leave runs out (`ChatTimelineHead.agentRun`), but not one whose head it recorded
 * before it marked them, nor is the chat being opened among them yet, so whatever learns that a
 * chat is a run notes it here (`noteAgentRuns`), and the sidebar, which lists people's chats,
 * leaves those out too. Such an old run never seen on this device is not known until it is.
 */
export const useAgentRuns = (): ReadonlySet<string> => useSyncExternalStore(store.subscribe, () => snapshot)

/** Notes that these chats are agents' runs. */
export const noteAgentRuns = (keys: readonly string[]) => {
  // Mostly they are known already, which what is kept in memory says without reading the store.
  if (keys.every((key) => snapshot.has(key))) return
  const known = store.read()
  const next = withAgentRuns(known, keys)
  if (next !== known) store.write([...next])
}
