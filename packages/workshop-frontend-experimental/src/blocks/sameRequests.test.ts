import { describe, expect, it } from 'vitest'
import { sameRequests } from './sameRequests'

const edit = (doc: string, more = {}) => ({ title: 'Edit Google Doc', resource: { title: doc }, service: { name: 'Google' }, ...more })

describe('sameRequests', () => {
  it('makes one row of the requests that do the same to the same thing, counted, in the order each first came', () => {
    const deleting = { title: 'Delete slide 3', resource: { title: 'Photo album' } }
    const rows = sameRequests([edit('Notes'), deleting, edit('Notes'), edit('Plan'), edit('Notes')])
    expect(rows.map(({ request, count }) => [request.title, request.resource?.title, count])).toEqual([
      ['Edit Google Doc', 'Notes', 3], ['Delete slide 3', 'Photo album', 1], ['Edit Google Doc', 'Plan', 1],
    ])
  })

  it('asks for approval on a row where any request it stands for does', () => {
    const [row] = sameRequests([edit('Notes'), edit('Notes', { required: true })])
    expect([row.count, row.request.required]).toEqual([2, true])
  })
})
