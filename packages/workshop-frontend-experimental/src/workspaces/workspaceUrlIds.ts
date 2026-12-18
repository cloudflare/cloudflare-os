import { isUrlId } from '@gadgets/workshop-shared/api'
import { isRecord, stored } from '@/prefs/stored'
import { TOKEN_KEY } from '@/rpc/token'

// Where and as this browser keeps them, which the old UI's workspaceUrlIds.ts must say the same of:
// the two UIs are one app at one origin, so what either learns the other knows, and signing out
// of either forgets it.
const KEY = 'workshop-app:workspace-url-ids'

// The most kept between visits: one more, and the one learned longest ago goes, to be learned again.
const MOST_KEPT = 500

const kept = stored<Record<string, string>>(
  KEY,
  (value) => (isRecord(value) && Object.entries(value).every(([urlId, id]) => isUrlId(urlId) && typeof id === 'string' && id !== '') ? (value as Record<string, string>) : undefined),
  {},
)

// Each workspace's id by its url id, in the order they were learned, and the other way round.
type Known = { ids: Map<string, string>; urlIds: Map<string, string> }
let known: Known | undefined
const listeners = new Set<() => void>()
// Set by signing out, here (`forgetWorkspaceUrlIds`) or in another tab, until a session is
// confirmed on this page again (`resumeWorkspaceUrlIds`): the outgoing account's sessions, still
// open while the page goes or in a tab left open, would otherwise keep telling it, and through it
// the browser, what was just forgotten.
let signedOut = false

// Read from the browser's storage the first time any is asked for, and kept in step with it from
// then: from here, and from another tab, so that a record written out whole never brings back
// what another tab took out of it.
const all = (): Known => {
  if (known) return known
  const ids = new Map(Object.entries(kept.read()))
  known = { ids, urlIds: new Map([...ids].map(([urlId, id]) => [id, urlId])) }
  return known
}

if (typeof addEventListener === 'function') {
  addEventListener('storage', (event) => {
    // Another tab signing out takes away the url ids, and the token where there is one (behind
    // Cloudflare Access there is none), whichever UI it shows.
    if (event.key === null || (event.newValue === null && (event.key === KEY || event.key === TOKEN_KEY))) {
      signedOut = true
    }
    if (event.key !== null && event.key !== KEY) return
    known = undefined
    for (const listener of listeners) listener()
  })
}

/**
 * Takes in that the workspace `workspaceId` is the one addresses name by `urlId`
 * (`WorkspaceMetadata.urlId`, or the url id a workspace was opened by), for this browser to know
 * from then on, between visits too: the app keeps everything by the workspace's id, and only its
 * address, and a link copied to it, name it by its url id. Nothing for what is no url id, or
 * while signing out.
 */
export const rememberWorkspaceUrlId = (workspaceId: string, urlId: string) => {
  const { ids, urlIds } = all()
  if (signedOut || !isUrlId(urlId) || isUrlId(workspaceId) || ids.get(urlId) === workspaceId) return
  // Neither changes for a workspace's life, but one that somehow did leaves nothing of the old behind.
  const named = ids.get(urlId)
  if (named !== undefined) urlIds.delete(named)
  const was = urlIds.get(workspaceId)
  if (was !== undefined) ids.delete(was)
  ids.set(urlId, workspaceId)
  urlIds.set(workspaceId, urlId)
  for (const [oldest, id] of ids) {
    if (ids.size <= MOST_KEPT) break
    ids.delete(oldest)
    urlIds.delete(id)
  }
  kept.write(Object.fromEntries(ids))
  for (const listener of listeners) listener()
}

/**
 * Forgets every url id this browser learned, from storage and from the page, for signing out:
 * they were told to the account signing out, and the page may stay up after all (`rpc/signOut`).
 * None is learned again until a session is confirmed here (`resumeWorkspaceUrlIds`).
 */
export const forgetWorkspaceUrlIds = () => {
  signedOut = true
  known = { ids: new Map(), urlIds: new Map() }
  try {
    localStorage.removeItem(KEY)
  } catch {
    // Nothing was kept.
  }
  for (const listener of listeners) listener()
}

/**
 * A session is confirmed on this page, by signing in or reconnecting (`rpc/RpcGate`): url ids are
 * learned again after a sign-out, here or in another tab, stopped it.
 */
export const resumeWorkspaceUrlIds = () => {
  signedOut = false
}

/**
 * The id of the workspace an address names by `name`: `name` itself where it is a workspace's id,
 * and for a url id (`isUrlId`) the workspace this browser knows it to be, or nothing where it is
 * yet to learn which (`useWorkspaceUrlId`).
 */
export const workspaceIdOf = (name: string): string | undefined => (isUrlId(name) ? all().ids.get(name) : name)

/** What an address names the workspace `workspaceId` by: its url id where that is known, else its id. */
export const workspaceAddressOf = (workspaceId: string): string => all().urlIds.get(workspaceId) ?? workspaceId

/** Calls `listener` each time a workspace's url id is learned, until the function it gives is called. */
export const subscribeToWorkspaceUrlIds = (listener: () => void) => {
  listeners.add(listener)
  return () => void listeners.delete(listener)
}
