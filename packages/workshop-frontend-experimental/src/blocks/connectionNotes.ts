/** What a template says of one of its connections to whoever uses it. */
export type ConnectionNote = {
  /** What it is called where it is set up: "Budget sheet". */
  title: string
  /** What to connect, in its creator's words. */
  description: string
  /** Whether what its creator has there is offered to start with. */
  suggest: boolean
}

/** One of a gadget's connections that a template made from it asks whoever uses it for. */
export type TemplateConnection = {
  /** The name the gadget's code knows it by, which is what its note is kept under. */
  name: string
  /** What it reaches: a service's resource, a model its code calls, or an agent it starts. */
  kind: 'service' | 'model' | 'agent'
  /** What it reaches now, as its workspace calls it, which is what suggesting it offers. */
  resource: string
  /** The service it is of, as the deployment names it, where it is one the deployment has. */
  service?: { name: string; logoUrl?: string; color?: string }
  /** What the template says of it now. */
  note: ConnectionNote
}

/**
 * The notes that were changed from what the template says now, by the name of their connection,
 * leaving out what only differs by the space round it, so that only those are kept. One that was
 * never changed is not kept as it stands, as its name then goes on following what it reaches.
 */
export const changedNotes = (connections: readonly TemplateConnection[], edited: Readonly<Record<string, ConnectionNote>>): Record<string, ConnectionNote> =>
  Object.fromEntries(connections.flatMap(({ name, note }) => {
    const next = edited[name]
    if (!next) return []
    const trimmed = { title: next.title.trim(), description: next.description.trim(), suggest: next.suggest }
    const same = trimmed.title === note.title.trim() && trimmed.description === note.description.trim() && trimmed.suggest === note.suggest
    return same ? [] : [[name, trimmed]]
  }))

/** What offering a connection's own to start with is called, by what it reaches. */
export const suggestWords = ({ kind, resource }: Pick<TemplateConnection, 'kind' | 'resource'>) => {
  if (kind === 'agent') return 'Suggest the model it runs on'
  return resource.trim() ? `Suggest “${resource.trim()}” to start with` : kind === 'model' ? 'Suggest this model to start with' : 'Suggest the one it has now to start with'
}
