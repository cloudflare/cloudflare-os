import { describe, expect, it } from 'vitest'
import { compactionNote } from './compactionNote'

describe('compactionNote', () => {
  it('says the summary stands in for everything above where the compaction is announced at the cut', () => {
    expect(compactionNote(0)).toBe('The agent now works from this summary in place of the conversation above.')
  })

  it('says how much of what is above was left in full, where it is announced further down', () => {
    expect(compactionNote(1)).toBe('The agent now works from this summary in place of the earlier conversation, and still has the last message in full.')
    expect(compactionNote(4)).toBe('The agent now works from this summary in place of the earlier conversation, and still has the last 4 messages in full.')
  })

  it('does not count what it cannot see the start of', () => {
    expect(compactionNote(undefined)).toBe('The agent now works from this summary in place of the earlier conversation, and still has the latest messages in full.')
  })
})
