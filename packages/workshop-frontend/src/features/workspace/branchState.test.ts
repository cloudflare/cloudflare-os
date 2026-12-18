import { describe, expect, it } from 'vitest'
import type { WorkpieceId, WorkpieceSummary } from '@gadgets/workshop-shared/api'
import { isBehindMainline } from './branchState'

const workpieces = (...list: WorkpieceSummary[]) =>
  new Map<WorkpieceId, WorkpieceSummary>(list.map(w => [w.id, w]))

const pin = (gadgetId: number, mergedCommit: string) =>
  ({ gadgetId, baseCommit: mergedCommit, mergedCommit })

describe('isBehindMainline', () => {
  it('is behind once a pinned gadget head moved past what the pin merged', () => {
    const list = workpieces({ id: 1, type: 'gadget', title: 'A', commitId: 'new' })
    expect(isBehindMainline({ pins: [pin(1, 'old')] }, list)).toBe(true)
    expect(isBehindMainline({ pins: [pin(1, 'new')] }, list)).toBe(false)
  })

  it('ignores worktrees, drafts and gadgets it does not know', () => {
    const list = workpieces(
      { id: 1, type: 'worktree', title: 'W', chatId: 3, pinBase: 'a', headCommit: 'b', baseCommit: 'a' },
      { id: 2, type: 'gadget', title: 'Draft', chatId: 3 },
    )
    expect(isBehindMainline({ pins: [pin(1, 'x'), pin(2, 'y'), pin(9, 'z')] }, list)).toBe(false)
    expect(isBehindMainline(undefined, list)).toBe(false)
  })
})
