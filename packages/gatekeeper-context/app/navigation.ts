import { MANIFEST } from './skills/skillFiles'
import type { SkillsView } from './skills/skillsNavigation'

// The Context Library's app-local paths (see `@gadgets/workshop-shared/gatekeeper-app`), which the
// Workshop shows after the app's own address (/apps/context), one for each page of the app:
//
//   /                                             the skills and collections
//   /collections/<collectionId>                   a collection's page
//   /collections/<collectionId>/files             its documents
//   /collections/<collectionId>/files/<path>      a document in it, by its full path
//   /collections/<collectionId>/skills/<path>     a skill in it, by the path of its SKILL.md
//
// The first two and the fourth are the old design's too, so that its links still go where they
// did. A document path is only required to be non-empty. Reads are lenient (a path that names
// nothing reads as missing), and Git-mirrored files can have paths the web editor's mutation rules
// reject.

/**
 * The page a path the host delivered is of, on the tab it opens on. It comes from the address bar,
 * so anything else is none.
 */
export function viewAt(path: string): SkillsView | undefined {
  if (path === '/') return { page: 'home' }
  const [empty, collections, collectionId, kind, ...rest] = path.split('/')
  if (empty !== '' || collections !== 'collections' || !collectionId) return undefined
  if (kind === undefined) return { page: 'collection', id: collectionId, tab: 'skills' }
  const inner = rest.join('/')
  if (kind === 'files') return { page: 'documents', collectionId, path: inner || null }
  const manifest = inner === MANIFEST || inner.endsWith(`/${MANIFEST}`)
  if (kind === 'skills' && manifest) return { page: 'skill', id: `${collectionId}/${inner}`, tab: 'preview' }
  return undefined
}

/** The path of a page, whichever of its tabs is showing. */
export function pathOf(view: SkillsView): string {
  switch (view.page) {
    case 'home':
      return '/'
    case 'collection':
      return `/collections/${view.id}`
    case 'documents':
      return view.path === null ? `/collections/${view.collectionId}/files` : `/collections/${view.collectionId}/files/${view.path}`
    case 'skill': {
      // Its id is its collection's, then its SKILL.md's path there.
      const slash = view.id.indexOf('/')
      return `/collections/${view.id.slice(0, slash)}/skills/${view.id.slice(slash + 1)}`
    }
  }
}
