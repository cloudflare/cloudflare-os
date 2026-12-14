import type { ActionItem, ChatItem } from './chatItems'
import type { KeepAsk } from './ChatSession'
import type { BindingReach } from './useBindingTitles'

const quoted = (title: string) => `“${title}”`
const plural = (count: number, one: string, many: string) => `${count} ${count === 1 ? one : many}`

/**
 * What a chat's waiting changes do, a line each, in the words of whoever is asked to keep them.
 * A gadget, a connection or an agent spawner is named by `titleOf`, a gadget else by the title the
 * changes gave it, else plainly; what is given is said by name ("Connects “Calculator” to “Joke”"),
 * or by the title of the resource the binding reaches, else as "a connection". One of the user's AI
 * models is said as what the gadget may use ("Lets “Tip Jar” use Claude Haiku").
 */
export const keepChangeLines = (
  { changes, actions }: KeepAsk,
  titleOf: (gadgetId: number) => string | undefined,
  /** What a binding reaches, by the title people know it by, where it is known (`useBindingTitles`). */
  resourceOf: (gadgetId: number, binding: string) => BindingReach | undefined = () => undefined,
  /** Whether to say which gadgets they make, which a question that lists them says already. */
  made = true,
): string[] => {
  const created = new Map(changes.created.map(({ gadgetId, title }) => [gadgetId, title]))
  const name = (gadgetId: number) => {
    const title = titleOf(gadgetId) ?? created.get(gadgetId)
    return title ? quoted(title) : 'a gadget'
  }
  const lines = [
    ...(made ? changes.created.map(({ gadgetId }) => `Creates ${name(gadgetId)}`) : []),
    // A gadget whose code changes is listed as itself, with how many of its files, not as a line.
    ...changes.bindings.map(({ gadgetId, name: binding, target }) => {
      // The name the code reaches it by means nothing to most people, so it is never said.
      const titled = titleOf(target)
      const resource = resourceOf(gadgetId, binding)
      if (titled === undefined && resource?.model) return `Lets ${name(gadgetId)} use ${resource.title}`
      const reached = titled ?? resource?.title
      return `Connects ${name(gadgetId)} to ${reached ? quoted(reached) : 'a connection'}`
    }),
    ...changes.updates.map(({ gadgetId }) => `Updates ${name(gadgetId)} to its blueprint’s latest version`),
  ]
  // Keeping applies the actions waiting in the chat, which each card above also asks about.
  if (actions > 0) lines.push(`Carries out ${plural(actions, 'action', 'actions')} waiting on your OK`)
  if (changes.mainline) lines.push('Brings in changes kept elsewhere since this chat began')
  if (changes.conflicts.length) lines.push(`Leaves ${plural(changes.conflicts.length, 'file', 'files')} with conflicts to fix`)
  // The same line twice says nothing more, as for two resources of one name.
  return [...new Set(lines)]
}

/** What to know before keeping them, the weightiest first: nothing, for code alone. */
export const keepReason = ({ changes }: KeepAsk): string | undefined => {
  if (changes.conflicts.length) return 'Some files have conflicts to look over first.'
  if (changes.bindings.length) return 'Connecting a gadget to something needs your OK.'
  if (changes.updates.length || changes.mainline) return 'Look the updates over before you keep them.'
  return undefined
}

/**
 * The actions keeping carries out, of the conversation's rows, each once: every one still pending
 * but a creation, which is saved on its own, and one kept already. One the agent waited on is
 * among them once it no longer does, left unanswered while the user wrote on instead: keeping
 * applies it with the rest, so the question lists it and its Deny refuses it.
 */
export const keptActions = (rows: readonly ChatItem[]): ActionItem[] => [
  ...new Map(rows.flatMap((item) => (item.kind === 'action' && item.state === 'pending' && !item.creation && !item.kept ? [[item.actionId, item] as const] : []))).values(),
]

/**
 * The waiting actions the keep card asks about, which its Deny refuses: all of them, but in Auto those
 * its organization requires approval for alone when there are some, as what else waits goes ahead
 * with them, as Auto would have had it (`KeepChangesCard`, which words its question the same way).
 */
export const askedActions = <Action extends { needsApproval: boolean }>(queued: readonly Action[], automatic: boolean): readonly Action[] => {
  const required = automatic ? queued.filter(({ needsApproval }) => needsApproval) : []
  return required.length > 0 ? required : queued
}
