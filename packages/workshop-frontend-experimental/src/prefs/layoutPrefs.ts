import { isRecord, stored } from './stored'

/** How this person likes the app laid out, on this device. Never part of what a link shares. */
export type LayoutPrefs = {
  sidebar?: { collapsed: boolean; width: number }
  /** The aside's share of the room beside the sidebar, 0 to 1. */
  asideShare?: number
  /**
   * The pages, a chat's or a workspace's own (`lastShown`'s keys), where the aside was last put
   * away, latest last: gone back to, they are as they were left, rather than with what was last
   * shown beside them.
   */
  asideAwayIn?: string[]
  /**
   * The library's sidebar, what a chat's workspace has, was put away when last left (`false`), or
   * was out: it is out until first put away (`libraryOut`).
   */
  libraryOpen?: boolean
  /** How wide the library's sidebar was left, in pixels. */
  libraryWidth?: number
  /** What a chat makes is shown beside it as it is made, rather than when asked for. It is, until switched off. */
  opensNewOutputs?: boolean
}

const finite = (value: unknown) => (typeof value === 'number' && Number.isFinite(value) ? value : undefined)

const parse = (value: unknown): LayoutPrefs | undefined => {
  if (!isRecord(value)) return undefined
  const { sidebar, asideShare, asideAwayIn, libraryOpen, libraryWidth, opensNewOutputs } = value
  const width = isRecord(sidebar) ? finite(sidebar.width) : undefined
  return {
    sidebar: isRecord(sidebar) && width !== undefined ? { collapsed: sidebar.collapsed === true, width } : undefined,
    asideShare: finite(asideShare),
    asideAwayIn: Array.isArray(asideAwayIn) ? asideAwayIn.filter((key): key is string => typeof key === 'string') : undefined,
    libraryOpen: typeof libraryOpen === 'boolean' ? libraryOpen : undefined,
    libraryWidth: finite(libraryWidth),
    opensNewOutputs: typeof opensNewOutputs === 'boolean' ? opensNewOutputs : undefined,
  }
}

const store = stored<LayoutPrefs>('workshop-app:layout', parse, {})

export const readLayoutPrefs = store.read

const listeners = new Set<() => void>()

/** Keeps `change`, along with what was kept already, and tells whoever listens. */
export const writeLayoutPrefs = (change: LayoutPrefs) => {
  store.write({ ...store.read(), ...change })
  for (const listener of listeners) listener()
}

/** Hears of each change made here, for `useSyncExternalStore`. */
export const subscribeLayoutPrefs = (listener: () => void) => {
  listeners.add(listener)
  return () => void listeners.delete(listener)
}

/** Whether the library's sidebar is out on this device: it is until it is first put away (`LayoutPrefs.libraryOpen`). */
export const libraryOut = () => readLayoutPrefs().libraryOpen !== false
