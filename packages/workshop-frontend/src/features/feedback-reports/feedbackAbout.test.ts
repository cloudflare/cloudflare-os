import { describe, expect, it } from 'vitest'
import type { OwnFeedbackReport } from '@gadgets/workshop-shared/api'
import { feedbackAbout } from './feedbackAbout'

const report = (id: string, fields: Partial<OwnFeedbackReport>): OwnFeedbackReport => ({
  id,
  text: id,
  status: 'new',
  filedAt: new Date(0),
  reporter: { id: 'rita', name: 'Rita' },
  context: {},
  images: [],
  unseen: false,
  ...fields,
})

describe('feedbackAbout', () => {
  it('keeps the reports about the workspace, closed ones included, in their order', () => {
    const reports = [
      report('a', { context: { workspaceId: 'w1', chatId: 3 }, status: 'answered' }),
      report('b', { context: { workspaceId: 'w2' } }),
      report('c', { context: {} }),
      report('d', { context: { workspaceId: 'w1' }, status: 'closed' }),
      report('e', { context: { workspaceId: 'w1' }, status: 'waitingOnReporter', unseen: true }),
    ]

    expect(feedbackAbout(reports, 'w1').map(({ id }) => id)).toEqual(['a', 'd', 'e'])
  })

  it('keeps none where no report is about the workspace', () => {
    expect(feedbackAbout([report('a', { context: { workspaceId: 'w2' } })], 'w1')).toEqual([])
  })
})
