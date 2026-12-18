import type { WorkpieceId, WorkpieceSummary } from '@gadgets/workshop-shared/api'

/** What a workpiece shows in the pane: a gadget any of these, a worktree only its code. */
export type WorkpieceView = 'app' | 'code' | 'connections' | 'console' | 'commits'

/** Each view's name, in the order a gadget's menu lists them. */
export const WORKPIECE_VIEWS: readonly { value: WorkpieceView; label: string }[] = [
  { value: 'app', label: 'UI' },
  { value: 'code', label: 'Code' },
  { value: 'connections', label: 'Bindings' },
  { value: 'console', label: 'Console' },
  { value: 'commits', label: 'Commits' },
]

/** The view a workpiece's own tab shows: a gadget's UI, or a worktree's code, all it has. */
export const primaryView = (type: WorkpieceSummary['type'] | undefined): WorkpieceView =>
  type === 'worktree' ? 'code' : 'app'

/**
 * The pane tab of a workpiece's view: the workpiece's id for its primary view, so its tab keeps
 * the key a bare `w` names, else `id:view`, a tab of its own.
 */
export const workpieceTabKey = (id: WorkpieceId, view: WorkpieceView, type: WorkpieceSummary['type'] | undefined) =>
  view === primaryView(type) ? String(id) : `${id}:${view}`

/** The workpiece and view a workpiece tab's key names, or null for another tab's key. */
export const parseWorkpieceTabKey = (key: string): { id: WorkpieceId; view: WorkpieceView | null } | null => {
  const [id, view] = key.split(':')
  if (!/^\d+$/.test(id)) return null
  if (view === undefined) return { id: Number(id), view: null }
  return WORKPIECE_VIEWS.some(known => known.value === view) ? { id: Number(id), view: view as WorkpieceView } : null
}
