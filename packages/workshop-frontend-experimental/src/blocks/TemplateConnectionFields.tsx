import { useEffect, useId, useState } from 'react'
import { PackageIcon, RoboticIcon } from '@/components/icons'
import { Button, Switch, TextField } from '@gadgets/ui'
import { ServiceLogo } from '@/components/ServiceLogo'
import { useHandler } from '@/hooks/useHandler'
import { changedNotes, suggestWords, type ConnectionNote, type TemplateConnection } from './connectionNotes'

/** Reads a gadget's connections that a template carries, with what the template says of each now, rejecting with why it could not. */
export type ReadConnections = () => Promise<TemplateConnection[]>

type ConnectionsState = { status: 'loading' } | { status: 'ready'; connections: TemplateConnection[] } | { status: 'failed'; message: string }

const messageOf = (error: unknown) => (error instanceof Error ? error.message : String(error))

/**
 * What a template's dialog keeps of its connections while it is open: they are read once it is
 * (`read`, and again on Try again), what is typed of each is kept over what was read, and
 * `changed` is what was changed from that, which is all that needs keeping. `field` is what
 * `TemplateConnectionFields` is drawn with. Given no `read`, there are none.
 */
export const useConnectionNotes = (read: ReadConnections | undefined) => {
  const [state, setState] = useState<ConnectionsState>({ status: 'loading' })
  const [edited, setEdited] = useState<Record<string, ConnectionNote>>({})
  const [attempt, setAttempt] = useState(0)
  // Whichever `read` it was last rendered with, so that a new one each render does not read again.
  const readNow = useHandler(() => read?.())
  const reads = read !== undefined

  useEffect(() => {
    if (!reads) return
    let current = true
    readNow()?.then(
      (connections) => {
        if (current) setState({ status: 'ready', connections })
      },
      (error: unknown) => {
        if (current) setState({ status: 'failed', message: messageOf(error) })
      },
    )
    return () => {
      current = false
    }
  }, [reads, attempt, readNow])

  return {
    changed: state.status === 'ready' ? changedNotes(state.connections, edited) : {},
    field: {
      state,
      notes: edited,
      onNoteChange: (name: string, note: ConnectionNote) => setEdited((was) => ({ ...was, [name]: note })),
      onRetry: () => {
        setState({ status: 'loading' })
        setAttempt((was) => was + 1)
      },
    },
  }
}

export type TemplateConnectionFieldsProps = ReturnType<typeof useConnectionNotes>['field'] & {
  /** Nothing can be changed, as while the dialog it is in is saving. */
  disabled?: boolean
}

const NOTE_PLACEHOLDER: Record<TemplateConnection['kind'], string> = {
  service: 'What should people connect here?',
  model: 'What is this model used for?',
  agent: 'What does this agent do?',
}

/**
 * What a template says of each of its gadget's connections to whoever uses it, who sets each up
 * with their own: a name, a note saying what to connect, and whether what its creator has there
 * is suggested to start with (the resource, or the model). One to a card, with what it reaches
 * drawn before it. Nothing, for a gadget with none.
 */
export const TemplateConnectionFields = ({ state, notes, onNoteChange, onRetry, disabled = false }: TemplateConnectionFieldsProps) => {
  const headingId = useId()
  if (state.status === 'ready' && state.connections.length === 0) return null
  return (
    <section aria-labelledby={headingId} className="flex flex-col gap-1.5">
      <h3 id={headingId} className="text-sm font-medium text-kumo-default">Connections</h3>
      <p className="text-sm text-pretty text-kumo-subtle">Whoever uses the blueprint sets each of these up with their own. Name each one and say what to connect.</p>
      {state.status === 'loading' && <p role="status" className="appears-late py-2 text-sm text-kumo-subtle">Reading its connections…</p>}
      {state.status === 'failed' && (
        <p className="flex flex-wrap items-center gap-x-3 text-sm text-kumo-subtle">
          Couldn’t read its connections: {state.message}
          <Button variant="ghost" onClick={onRetry}>Try again</Button>
        </p>
      )}
      {state.status === 'ready' && (
        <ul className="mt-1 flex flex-col gap-2">
          {state.connections.map((connection) => {
            const { name, kind, service } = connection
            const note = notes[name] ?? connection.note
            // What it is called to whoever uses the template, or failing that to its code.
            const called = note.title.trim() || connection.note.title || name
            return (
              <li key={name} className="flex items-start gap-3 rounded-(--surface-radius) bg-kumo-tint p-3">
                {kind === 'service'
                  ? <ServiceLogo name={service?.name ?? called} src={service?.logoUrl} color={service?.color} small />
                  : (
                      <span aria-hidden="true" className="grid size-10 shrink-0 place-items-center rounded-full bg-kumo-fill text-kumo-default">
                        {kind === 'agent' ? <RoboticIcon className="size-5" /> : <PackageIcon className="size-5" />}
                      </span>
                    )}
                <div className="flex min-w-0 flex-1 flex-col gap-2">
                  <TextField
                    aria-label={`Name for ${connection.note.title || name}`}
                    placeholder={connection.resource || name}
                    disabled={disabled}
                    value={note.title}
                    onValueChange={(title) => onNoteChange(name, { ...note, title })}
                  />
                  <TextField
                    aria-label={`Note for ${called}`}
                    rows={2}
                    placeholder={NOTE_PLACEHOLDER[kind]}
                    disabled={disabled}
                    value={note.description}
                    onValueChange={(description) => onNoteChange(name, { ...note, description })}
                  />
                  <Switch
                    label={<span className="text-sm font-normal text-kumo-subtle">{suggestWords(connection)}</span>}
                    checked={note.suggest}
                    disabled={disabled}
                    onCheckedChange={(suggest) => onNoteChange(name, { ...note, suggest })}
                  />
                </div>
              </li>
            )
          })}
        </ul>
      )}
    </section>
  )
}
