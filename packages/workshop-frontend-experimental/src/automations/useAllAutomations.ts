import { useEffect, useState, useSyncExternalStore } from 'react'
import type { BoundHookInfo } from '@gadgets/workshop-shared/api'
import { useApi } from '@/rpc/ApiContext'
import { automationsOf, type Automation } from './automations'
import { WorkspaceHooksFeed } from './WorkspaceHooksFeed'

/** Every workspace's automations, as far as the account knows them. */
export type AllAutomationsState =
  | { /** Until the account has said, nothing is known. */ status: 'loading'; automations: Automation[] }
  | { status: 'ready'; automations: Automation[] }
  | { status: 'failed'; automations: Automation[]; message: string; retry: () => void }

// A switch turned, shown so while the hook is the one it was turned over: the next the account
// says of it tells whether the workspace kept it.
type Turned = { enabled: boolean; over: BoundHookInfo }

/**
 * Everything set up to run by itself in the workspaces the user builds in, for the Automations
 * page: each workspace's hooks, as the account keeps them (`WorkspaceHooksFeed`), followed while
 * the page is up, which opens no workspace and hears of a switch turned anywhere. `setEnabled`
 * turns one on or off as a workspace's tab does, and `remove` deletes one for good.
 */
export const useAllAutomations = () => {
  const { api, reconnecting } = useApi()
  const [feed] = useState(() => new WorkspaceHooksFeed())
  useEffect(() => {
    // Over a lost connection it could only fail; the new connection's `api` subscribes.
    if (reconnecting) return
    feed.start({ subscribe: (listener) => api.subscribeToWorkspaceHooks(listener) })
    return () => feed.stop()
  }, [api, reconnecting, feed])
  const hooks = useSyncExternalStore(feed.subscribe, feed.getSnapshot)
  const [turned, setTurned] = useState<ReadonlyMap<string, Turned>>(new Map())
  // Those deleted, by key, each as the hook it was: kept out while the account still has that one,
  // which it drops once the workspace has told it.
  const [removed, setRemoved] = useState<ReadonlyMap<string, BoundHookInfo>>(new Map())

  const automations = [...hooks.workspaces]
    .flatMap(([workspaceId, bound]) => automationsOf(workspaceId, bound))
    .filter(({ key, hook }) => removed.get(key) !== hook)
    .map((automation) => {
      const turn = turned.get(automation.key)
      return turn && turn.over === automation.hook ? { ...automation, hook: { ...automation.hook, enabled: turn.enabled } } : automation
    })
  const state: AllAutomationsState = hooks.known
    ? { status: 'ready', automations }
    : hooks.failure
      ? { status: 'failed', automations, ...hooks.failure }
      : { status: 'loading', automations }

  const turn = (key: string, value: Turned | undefined) => setTurned((current) => {
    const next = new Map(current)
    if (value) next.set(key, value)
    else next.delete(key)
    return next
  })
  // The hook as the account has it, which one listed with a switch turned is a copy of.
  const told = ({ workspaceId, hook }: Automation) => feed.getSnapshot().workspaces.get(workspaceId)?.find(({ id }) => id === hook.id)

  /** Turns one on or off: shown at once, and put back, rejecting with why, when its workspace refuses. */
  const setEnabled = async (automation: Automation, enabled: boolean) => {
    const { key, workspaceId, hook } = automation
    const over = told(automation)
    if (over) turn(key, { enabled, over })
    const overseer = api.openWorkspace(workspaceId)
    try {
      await (enabled ? overseer.enableHook(hook.id) : overseer.disableHook(hook.id))
    } catch (error) {
      turn(key, undefined)
      throw error
    } finally {
      overseer[Symbol.dispose]()
    }
  }

  /** Deletes one for good: gone from the list once its workspace has done it, rejecting with why where it refuses. */
  const remove = async (automation: Automation) => {
    const { key, workspaceId, hook } = automation
    const overseer = api.openWorkspace(workspaceId)
    try {
      await overseer.deleteHook(hook.id)
    } finally {
      overseer[Symbol.dispose]()
    }
    // As the account has it now: one it already dropped, or bound anew since, is not kept out.
    const over = told(automation)
    if (over) setRemoved((current) => new Map(current).set(key, over))
  }

  return { state, setEnabled, remove }
}
