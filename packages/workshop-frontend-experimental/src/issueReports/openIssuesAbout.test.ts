import { describe, expect, it } from 'vitest'
import type { OwnIssueReport } from '@gadgets/workshop-shared/api'
import { openIssuesAbout } from './openIssuesAbout'

const report = (id: string, fields: Partial<OwnIssueReport>): OwnIssueReport => ({
  id,
  text: id,
  priority: 'medium',
  status: 'new',
  filedAt: new Date(0),
  reporter: { id: 'rita', name: 'Rita' },
  context: {},
  images: [],
  unseen: false,
  ...fields,
})

describe('openIssuesAbout', () => {
  it('keeps the reports about the workspace that are not closed, in their order', () => {
    const reports = [
      report('a', { context: { workspaceId: 'w1', chatId: 3 }, status: 'answered' }),
      report('b', { context: { workspaceId: 'w2' } }),
      report('c', { context: {} }),
      report('d', { context: { workspaceId: 'w1' }, status: 'closed' }),
      report('e', { context: { workspaceId: 'w1' }, status: 'waitingOnReporter', unseen: true }),
    ]

    expect(openIssuesAbout(reports, 'w1').map(({ id }) => id)).toEqual(['a', 'e'])
  })

  it('keeps none where no report is about the workspace', () => {
    expect(openIssuesAbout([report('a', { context: { workspaceId: 'w2' } })], 'w1')).toEqual([])
  })
})
