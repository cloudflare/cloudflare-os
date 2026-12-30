import type { ActionItem, ChatFeed, OutputItem } from './chatItems'

const isOutput = (item: { kind: string }): item is OutputItem => item.kind === 'output'

/**
 * Tells what a chat makes while it is open from what it had made by then, so that only the first
 * is shown without being asked for. What was there when the chat was opened is not, nor is what
 * comes in with its earlier history: only an output that turns up at the end of the conversation
 * (`pinned`), once. Nor is a worktree, which is the agent's scratch code rather than something
 * made to be looked at: its card opens it for whoever wants to.
 */
export class NewOutputs {
  #seen?: Set<string>

  /** The output made since this was last asked, the latest of several. None the first time, when all of them are what the chat had. */
  take({ items, pinned }: Pick<ChatFeed, 'items' | 'pinned'>): OutputItem | undefined {
    const first = this.#seen === undefined
    const seen = (this.#seen ??= new Set())
    const made = pinned.filter(isOutput).filter(({ key, type }) => type !== 'worktree' && !seen.has(key))
    for (const { key } of [...items, ...pinned].filter(isOutput)) seen.add(key)
    return first ? undefined : made.at(-1)
  }
}

const isAction = (item: { kind: string }): item is ActionItem => item.kind === 'action'
// What an action changes: its connection, and the item of it it names.
const where = (action: ActionItem) => `${action.gatekeeperId} ${action.location?.anchor ?? ''}`

/**
 * Tells the changes a chat queues on its connections while it is open from those it had by then,
 * as `NewOutputs` does what it makes: an action that waits to be kept (`waitsForKeep`), however
 * the chat's changes are kept, whose connection draws what it changes (`draws`), the first time
 * the chat changes a thing, so that what the change does is seen beside the chat as it is made.
 * Once, as a gadget is shown when it is made and not when it is changed again: no later change
 * to the thing is shown, nor one to a thing the chat had changed by the time it was opened, nor
 * to one that gave way to something made after it (`NewToShow`). One whose
 * connection has not said yet whether it draws is looked at again next time, whatever became of
 * it meanwhile but denied: in Auto it may be applied before its connection answers.
 */
export class NewChanges {
  #seen?: Set<string>
  // What was changed before its connection said whether it draws.
  #asked = new Set<string>()

  /** The latest such action since this was last asked. None the first time, when all of them are what the chat had. */
  take({ items, pinned }: Pick<ChatFeed, 'items' | 'pinned'>, draws: (action: ActionItem) => boolean): ActionItem | undefined {
    if (this.#seen === undefined) {
      // One denied by then changed nothing, as one denied later does not.
      this.#seen = new Set([...items, ...pinned].filter(isAction).filter(({ state }) => state !== 'denied').map(where))
      return undefined
    }
    let shown: ActionItem | undefined
    // Wherever it is: one that waits to be kept is in the conversation, where it was made.
    for (const action of [...items, ...pinned].filter(isAction)) {
      const changed = where(action)
      // One denied changes nothing: what it would have changed is still to be shown, when something does.
      if (action.state === 'denied' || action.gatekeeperId === undefined || this.#seen.has(changed) || !(action.waitsForKeep || this.#asked.has(changed))) continue
      if (!draws(action)) {
        this.#asked.add(changed)
        continue
      }
      this.#seen.add(changed)
      shown = action
    }
    return shown
  }
}

/** Which to show of what a chat made and what it changed, taken together: the later in the conversation, the change where one message has both. */
export const laterOf = (made: OutputItem | undefined, changed: ActionItem | undefined) => (changed && (!made || changed.id >= made.id) ? changed : made)

/**
 * Tells what to show beside a chat by itself: what it makes and what it changes while it is open
 * (`NewOutputs`, `NewChanges`), the later of the two, and none from before the last one told, as
 * a change is whose connection says only afterwards that it draws it.
 */
export class NewToShow {
  #outputs = new NewOutputs()
  #changes = new NewChanges()
  #latest = -1

  take(feed: Pick<ChatFeed, 'items' | 'pinned'>, draws: (action: ActionItem) => boolean): OutputItem | ActionItem | undefined {
    const next = laterOf(this.#outputs.take(feed), this.#changes.take(feed, draws))
    if (!next || next.id < this.#latest) return undefined
    this.#latest = next.id
    return next
  }
}
