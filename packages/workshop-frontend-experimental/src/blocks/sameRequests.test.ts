import { describe, expect, it } from 'vitest'
import { sameRequests } from './sameRequests'

const edit = (doc: string, more = {}) => ({ title: 'Edit Google Doc', resource: { title: doc }, service: { name: 'Google' }, ...more })

const add = (item: string) => ({ title: 'Add a slide', resource: { title: 'Deck' }, item })

describe('sameRequests', () => {
  it('makes one row of the requests that do the same to the same thing, counted, in the order each first came', () => {
    const deleting = { title: 'Delete slide 3', resource: { title: 'Photo album' } }
    const rows = sameRequests([edit('Notes'), deleting, edit('Notes'), edit('Plan'), edit('Notes')])
    expect(rows.map(({ request, count }) => [request.title, request.resource?.title, count])).toEqual([
      ['Edit Google Doc', 'Notes', 3], ['Delete slide 3', 'Photo album', 1], ['Edit Google Doc', 'Plan', 1],
    ])
  })

  it('keeps apart the same change to two items of one resource, such as two files of a folder', () => {
    expect(sameRequests([add('slides:a'), add('slides:b'), add('slides:a')]).map(({ request, count }) => [request.item, count]))
      .toEqual([['slides:a', 2], ['slides:b', 1]])
  })

  it('says which actions a row stands for, each by its id, for the row to be denied by', () => {
    const rows = sameRequests([edit('Notes', { id: 4 }), edit('Plan', { id: 5 }), edit('Notes', { id: 7 }), edit('Plan')])
    expect(rows.map(({ ids, count }) => [ids, count])).toEqual([[[4, 7], 2], [[5], 2]])
  })

  it('asks for approval on a row where any request it stands for does', () => {
    const [row] = sameRequests([edit('Notes'), edit('Notes', { required: true })])
    expect([row.count, row.request.required]).toEqual([2, true])
  })
})
