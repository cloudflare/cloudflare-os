import type { WorkspaceSummary } from '@gadgets/workshop-shared/api'

/** What in a workspace waits on the user, by kind: its gadgets that ask something, and its chats. */
export type WaitingCounts = { gadgets: number; chats: number }

const count = (n: number, one: string, many: string) => (n === 1 ? one : `${n} ${many}`)

/**
 * What waits on the user in a workspace, in a few words for its line in the sidebar, where
 * anything does: as particular as it can be where it is all of one kind ("2 gadgets need you"),
 * and only how much where it is of several ("3 things need you").
 */
export const waitingWords = ({ gadgets, chats }: WaitingCounts): string | undefined => {
  if (gadgets > 0 && chats > 0) return `${gadgets + chats} things need you`
  if (gadgets > 0) return count(gadgets, 'A gadget needs you', 'gadgets need you')
  if (chats > 0) return count(chats, 'A chat needs you', 'chats need you')
  return undefined
}

/**
 * What waits on the user in a workspace: the gadgets that ask something, each once, as its summary
 * says (`WorkspaceSummary.waiting`), and `chats`, how many of the viewer's chats there wait on
 * someone, as their heads say (`chatsWaitingOf`). No gadgets, where the workspace has not said.
 */
export const waitingCountsOf = (summary: WorkspaceSummary | undefined, chats: number): WaitingCounts => ({
  gadgets: summary?.waiting.length ?? 0,
  chats,
})
