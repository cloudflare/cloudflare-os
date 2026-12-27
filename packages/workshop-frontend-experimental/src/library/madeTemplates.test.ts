import { expect, it } from 'vitest'
import { madeStateOf, madeTemplatesOf, withUnfinished } from './madeTemplates'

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

it('says a gadget has no template only once its workspace has answered the last asking', () => {
  const none = { status: 'ready', templates: [] }
  // Its owner's account lists none, and the workspace is still to say: one may have stopped before it reached the account.
  expect(madeStateOf([], undefined, 0)).toEqual({ status: 'loading' })
  expect(madeStateOf([], { revision: 0, summaries: [] }, 0)).toEqual(none)
  // Asked again, as after a creation that failed: what it said before is no longer what it has.
  expect(madeStateOf([], { revision: 0, summaries: [] }, 1)).toEqual({ status: 'loading' })
  expect(madeStateOf([], { revision: 1, summaries: [{ id: 'c', title: 'Notes', description: '', version: 1, dirty: true }] }, 1))
    .toEqual({ status: 'ready', templates: [{ id: 'c', title: 'Notes', description: '', version: 1, unfinished: true }] })
  // It could not say: that is not leave to make one, whatever it said the time before.
  expect(madeStateOf([], { revision: 1, failed: 'Unreachable.', summaries: [] }, 1)).toEqual({ status: 'failed', message: 'Unreachable.' })
  // The same for a builder, who has the workspace's word alone.
  expect(madeStateOf(undefined, undefined, 0)).toEqual({ status: 'loading' })
  expect(madeStateOf(undefined, { revision: 0, summaries: [] }, 0)).toEqual(none)
  expect(madeStateOf(undefined, { revision: 0, summaries: [] }, 1)).toEqual({ status: 'loading' })
  expect(madeStateOf(undefined, { revision: 1, failed: 'Unreachable.' }, 1)).toEqual({ status: 'failed', message: 'Unreachable.' })
})

it('shows the templates a gadget has whether or not its workspace has answered', () => {
  const counter = { id: 'a', title: 'Counter', description: '', version: 3 }
  const shown = { status: 'ready', templates: [counter] }
  // The owner's, from their account, which is live.
  expect(madeStateOf([counter], undefined, 0)).toEqual(shown)
  expect(madeStateOf([counter], { revision: 0, failed: 'Unreachable.' }, 1)).toEqual(shown)
  // A builder's, as the workspace last listed them, while it is asked again or could not say.
  expect(madeStateOf(undefined, { revision: 0, summaries: [counter] }, 1)).toEqual(shown)
  expect(madeStateOf(undefined, { revision: 1, failed: 'Unreachable.', summaries: [counter] }, 1)).toEqual(shown)
})
