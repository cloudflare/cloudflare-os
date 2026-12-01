import { describe, expect, it } from 'vitest'
import { pathOf, viewAt } from './navigation'

describe('Context app paths', () => {
  it.each([
    ['/', { page: 'home' }],
    ['/collections/c1', { page: 'collection', id: 'c1', tab: 'skills' }],
    ['/collections/c1/files', { page: 'documents', collectionId: 'c1', path: null }],
    ['/collections/c1/files/guides/a b#?%.md', { page: 'documents', collectionId: 'c1', path: 'guides/a b#?%.md' }],
    // Git-mirrored files may exceed the 1,024-character limit on web edits and must still open.
    [`/collections/c1/files/${'x'.repeat(1_025)}.md`, { page: 'documents', collectionId: 'c1', path: `${'x'.repeat(1_025)}.md` }],
    ['/collections/c1/skills/SKILL.md', { page: 'skill', id: 'c1/SKILL.md', tab: 'preview' }],
    ['/collections/c1/skills/team/report/SKILL.md', { page: 'skill', id: 'c1/team/report/SKILL.md', tab: 'preview' }],
  ] as const)('round-trips %s', (path, view) => {
    expect(viewAt(path)).toEqual(view)
    expect(pathOf(view)).toBe(path)
  })

  it('gives one path to every tab of a page', () => {
    expect(pathOf({ page: 'skill', id: 'c1/report/SKILL.md', tab: 'files', file: 'notes.md' })).toBe('/collections/c1/skills/report/SKILL.md')
    expect(pathOf({ page: 'collection', id: 'c1', tab: 'settings' })).toBe('/collections/c1')
  })

  it.each([
    '',
    'collections/c1',
    '/collections',
    '/collections/',
    '/c1',
    '/collections/c1/docs/a.md',
    '/collections/c1/skills',
    '/collections/c1/skills/report/notes.md',
  ])('names no page at %j', (path) => {
    expect(viewAt(path)).toBeUndefined()
  })
})
