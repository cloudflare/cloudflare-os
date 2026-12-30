/**
 * What the people and workspaces part's address says beside its part: which listing shows
 * (`?list=workspaces`, the people where it says nothing), and the account (`?user=`) or the
 * workspace (`?workspace=`) open, of which an address names at most one, with the feedback
 * report it was opened from (`?report=`), so that another tab or a reload opens it for that
 * report too.
 */
export type DirectorySearch = { list?: 'workspaces'; user?: string; workspace?: string; report?: string }

// An id as an address may say it: a user's or a workspace's, whole, and never empty. One that an
// address did not quote, as an older link's may not, was read as the number, the truth value or
// the null it looks like, and is the id that reads so.
const idOf = (value: unknown) => {
  const id = typeof value === 'string' ? value : typeof value === 'number' || typeof value === 'boolean' || value === null ? String(value) : ''
  return id !== '' ? id : undefined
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
