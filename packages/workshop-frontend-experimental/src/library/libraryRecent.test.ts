import { describe, expect, it } from 'vitest'
import type { OutputSummary } from '@gadgets/workshop-shared/api'
import { outputKey } from './libraryList'
import { needingYou } from './libraryRecent'

const NOW = new Date('2026-11-17T12:00:00Z')
const hoursAgo = (hours: number) => new Date(NOW.getTime() - hours * 3_600_000)
const output = (workpieceId: number, lastActive = NOW): OutputSummary => ({
  workspaceId: 'w',
  workpieceId,
  title: `Output ${workpieceId}`,
  workspaceTitle: 'Workspace',
  created: NOW,
  lastActive,
})

describe('needingYou', () => {
  const outputs = [output(1, hoursAgo(5)), output(2, hoursAgo(1)), output(3, hoursAgo(2)), output(4)]
  const waiting = new Map([[outputKey(outputs[0]), 1], [outputKey(outputs[1]), 1], [outputKey(outputs[2]), 3]])

  it('has what waits on the user, the most waiting first, then the latest active', () => {
    expect(needingYou(outputs, (each) => waiting.get(outputKey(each)) ?? 0).map(({ workpieceId }) => workpieceId)).toEqual([3, 2, 1])
  })
})
