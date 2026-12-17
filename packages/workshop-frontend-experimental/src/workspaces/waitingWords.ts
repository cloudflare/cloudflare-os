import type { WorkspaceSummary } from '@gadgets/workshop-shared/api'

/**
 * What in a workspace waits on the user, by kind: its gadgets that ask something, the chats people
 * had there, and its agents' runs.
 */
export type WaitingCounts = { gadgets: number; chats: number; runs: number }

const count = (n: number, one: string, many: string) => (n === 1 ? one : `${n} ${many}`)

/**
 * What waits on the user in a workspace, in a few words for its line in the sidebar, where
 * anything does: as particular as it can be where it is all of one kind ("2 agents need you"),
 * and only how much where it is of several ("3 things need you"). A run a gadget started that
 * waits on an approval is counted by its gadget too (`WorkspaceSummary.waiting`), which the counts
 * cannot tell apart from a gadget asking something itself, so the gadgets and the runs are taken
 * to be the same ones as far as they can be: one ask is never said twice, at the cost of saying
 * one too few where both wait apart.
 */
export const waitingWords = ({ gadgets, chats, runs }: WaitingCounts): string | undefined => {
  const others = Math.max(gadgets, runs)
  if (chats > 0 && others > 0) return `${chats + others} things need you`
  if (runs > 0 && runs >= gadgets) return count(runs, 'An agent needs you', 'agents need you')
  if (gadgets > 0) return count(gadgets, 'A gadget needs you', 'gadgets need you')
  if (chats > 0) return count(chats, 'A chat needs you', 'chats need you')
  return undefined
}

/**
 * What waits on the user in a workspace: the gadgets that ask something, each once, as its summary
 * says (`WorkspaceSummary.waiting`), and how many of the viewer's chats and of its agents' runs
 * there wait on someone, as their heads say (`chatsWaitingOf`). No gadgets, where the workspace
 * has not said.
 */
export const waitingCountsOf = (summary: WorkspaceSummary | undefined, waiting: { chats: number; runs: number } | undefined): WaitingCounts => ({
  gadgets: summary?.waiting.length ?? 0,
  chats: waiting?.chats ?? 0,
  runs: waiting?.runs ?? 0,
})
