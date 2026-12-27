import type { OutputSummary } from '@gadgets/workshop-shared/api'

/** What waits on the user of `outputs` (`waitingOf`): the most waiting first, then the latest active. */
export const needingYou = (outputs: readonly OutputSummary[], waitingOf: (output: OutputSummary) => number = () => 0) =>
  outputs
    .filter((output) => waitingOf(output) > 0)
    .toSorted((a, b) => waitingOf(b) - waitingOf(a) || b.lastActive.getTime() - a.lastActive.getTime())
