/**
 * What is said over a compaction's summary: what it stands in for, and what of the conversation
 * the agent still has as it was said. `kept` is how many of the messages shown before the point
 * the compaction is announced at it left in full; unknown where the cut is not among those shown.
 */
export const compactionNote = (kept: number | undefined): string => {
  const works = 'The agent now works from this summary in place of'
  if (kept === 0) return `${works} the conversation above.`
  const still = kept === undefined ? 'the latest messages' : kept === 1 ? 'the last message' : `the last ${kept} messages`
  return `${works} the earlier conversation, and still has ${still} in full.`
}
