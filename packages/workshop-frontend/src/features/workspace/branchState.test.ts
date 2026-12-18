import { describe, expect, it } from 'vitest'
import type { WorkpieceId, WorkpieceSummary } from '@gadgets/workshop-shared/api'
import { branchLabel, branchNeedsAttention, branchStateOf, isBehindMainline } from './branchState'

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

describe('branchLabel', () => {
  it('always names the mode, and adds only what the branch holds', () => {
    const none = workpieces()
    expect(branchLabel(branchStateOf({ mode: 'auto' }, undefined, none))).toBe('Auto')
    const review = branchStateOf({ mode: 'review', proposedChangeWorkpieces: [1, 2], pendingActions: 3 }, undefined, none)
    expect(branchLabel(review)).toBe('Review · 2 changed · 3 actions')
    expect(branchNeedsAttention(review)).toBe(true)
    const behind = branchStateOf({ mode: 'fork', pendingActions: 1 },
      { pins: [pin(1, 'old')] }, workpieces({ id: 1, type: 'gadget', title: 'A', commitId: 'new' }))
    expect(branchLabel(behind)).toBe('Fork · 1 action · behind mainline')
  })
})
