/**
 * What the people and workspaces part's address says beside its part: which listing shows
 * (`?list=workspaces`, the people where it says nothing), and the account (`?user=`) or the
 * workspace (`?workspace=`) open, of which an address names at most one, with the feedback
 * report it was opened from (`?report=`), so that another tab or a reload opens it for that
 * report too.
 */
export type DirectorySearch = { list?: 'workspaces'; user?: string; workspace?: string; report?: string }

// An id as an address may say it: a user's or a workspace's, never empty, and no longer than either is listed by.
const idOf = (value: unknown) => {
  const id = typeof value === 'string' ? value : typeof value === 'number' ? String(value) : ''
  return id !== '' && id.length <= 1000 ? id : undefined
}

/** What an address says of the people and workspaces, with whatever else it says left out. */
export const directoryOf = (search: Record<string, unknown>): DirectorySearch => {
  const report = idOf(search.report)
  const from = report === undefined ? {} : { report }
  const user = idOf(search.user)
  if (user !== undefined) return { user, ...from }
  const workspace = idOf(search.workspace)
  if (workspace !== undefined) return { workspace, ...from }
  return search.list === 'workspaces' ? { list: 'workspaces' } : {}
}
