import type { ChatFeed, OutputItem } from './chatItems'

const isOutput = (item: { kind: string }): item is OutputItem => item.kind === 'output'

/**
 * Tells what a chat makes while it is open from what it had made by then, so that only the first
 * is shown without being asked for. What was there when the chat was opened is not, nor is what
 * comes in with its earlier history: only an output that turns up at the end of the conversation
 * (`pinned`), once. Nor is a worktree, which is the agent's scratch code rather than something
 * made to be looked at: its card opens it for whoever wants to. Nor is anything a connection draws
 * (`PreviewItem`) or an action changes: those open only when asked for, from their cards.
 */
export class NewOutputs {
  #seen?: Set<string>
  // The latest message seen: an output from before it that turns up later was paged in with
  // earlier history, still in the open turn, and is no newer for that.
  #latest = -1

  /** The output made since this was last asked, the latest of several. None the first time, when all of them are what the chat had. */
  take({ items, pinned }: Pick<ChatFeed, 'items' | 'pinned'>): OutputItem | undefined {
    const first = this.#seen === undefined
    const seen = (this.#seen ??= new Set())
    const after = this.#latest
    const made = pinned.filter(isOutput).filter(({ key, type, id }) => type !== 'worktree' && !seen.has(key) && id >= after)
    for (const item of [...items, ...pinned]) {
      if (isOutput(item)) seen.add(item.key)
      this.#latest = Math.max(this.#latest, item.id)
    }
    return first ? undefined : made.at(-1)
  }
}
