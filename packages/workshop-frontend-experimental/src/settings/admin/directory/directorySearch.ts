/**
 * What the people and workspaces part's address says beside its part: which listing shows
 * (`?list=workspaces`, the people where it says nothing), and the account (`?user=`) or the
 * workspace (`?workspace=`) open, of which an address names at most one.
 */
export type DirectorySearch = { list?: 'workspaces'; user?: string; workspace?: string }

// An id as an address may say it: a user's or a workspace's, never empty, and no longer than either is listed by.
const idOf = (value: unknown) => {
  const id = typeof value === 'string' ? value : typeof value === 'number' ? String(value) : ''
  return id !== '' && id.length <= 1000 ? id : undefined
}

/** What an address says of the people and workspaces, with whatever else it says left out. */
export const directoryOf = (search: Record<string, unknown>): DirectorySearch => {
  const user = idOf(search.user)
  if (user !== undefined) return { user }
  const workspace = idOf(search.workspace)
  if (workspace !== undefined) return { workspace }
  return search.list === 'workspaces' ? { list: 'workspaces' } : {}
}
