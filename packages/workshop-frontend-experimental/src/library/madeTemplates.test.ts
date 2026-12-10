import { expect, it } from 'vitest'
import { madeTemplatesOf, withUnfinished } from './madeTemplates'

it('lists each template with its version, and says what each has to release', () => {
  expect(madeTemplatesOf([
    { id: 'a', title: 'Counter', description: 'Counts things', version: 3, unpublishedChanges: { code: true } },
    { id: 'b', title: 'Tally', description: '', version: 1 },
    { id: 'c', title: 'Notes', description: '', version: 2, unpublishedChanges: { bindings: true } },
  ])).toEqual([
    { id: 'a', title: 'Counter', description: 'Counts things', version: 3, changes: { code: true } },
    { id: 'b', title: 'Tally', description: '', version: 1 },
    { id: 'c', title: 'Notes', description: '', version: 2, changes: { bindings: true } },
  ])
})

it('says which stopped part-way through their last change, as the workspace lists them', () => {
  expect(madeTemplatesOf([
    { id: 'a', title: 'Counter', description: '', version: 3, dirty: true },
    { id: 'b', title: 'Tally', description: '', version: 1, dirty: false },
  ])).toEqual([
    { id: 'a', title: 'Counter', description: '', version: 3, unfinished: true },
    { id: 'b', title: 'Tally', description: '', version: 1 },
  ])
})

it('adds to the owner’s account what only the workspace says: which stopped part-way, and one that never reached the account', () => {
  const counter = { id: 'a', title: 'Counter', description: '', version: 3, unpublishedChanges: { code: true as const } }
  const tally = { id: 'b', title: 'Tally', description: '', version: 1 }
  // Until the workspace is read, they are as the account has them.
  expect(withUnfinished([counter, tally])).toEqual([counter, tally])
  expect(withUnfinished([counter, tally], [
    { ...counter, title: 'Counter, as it was', dirty: true },
    { ...tally, dirty: false },
    // Created, and stopped before the account heard of it.
    { id: 'c', title: 'Notes', description: '', version: 1, dirty: true },
    // Listed by the workspace alone, and whole: the account is about to say it.
    { id: 'd', title: 'Planner', description: '', version: 1 },
  ]).map(({ id, title, dirty }) => [id, title, dirty])).toEqual([
    ['a', 'Counter', true],
    ['b', 'Tally', undefined],
    ['c', 'Notes', true],
  ])
})
