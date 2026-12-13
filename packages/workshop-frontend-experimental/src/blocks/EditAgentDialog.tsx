import { useState } from 'react'
import { Cancel01Icon } from '@/components/icons'
import { Banner, Button, ConfirmMenu, Dialog, Select, Switch, Tag, TextField } from '@gadgets/ui'
import { AgentMark } from './AgentMark'
import type { AgentModel } from './SetUpAgentDialog'

/** One binding row in the agent editor: a workpiece the spawned agents may use, under `env.<name>`. */
export type AgentEnvRow = {
  target: number
  targetTitle: string
  name: string
  enabled: boolean
  /** Provisional in a chat; kept until accepted and not edited here. */
  pending?: boolean
}

/** What saving an edited agent produces. */
export type AgentEditSetup = {
  displayName: string
  modelId: string | null
  env: Record<string, number>
}

export type EditAgentDialogProps = {
  open: boolean
  onOpenChange: (open: boolean) => void
  initialName: string
  initialModelId: string | null
  /** Display label of the spawner's current model, used when the viewer's own models don't list it. */
  initialModelName?: string
  /** The viewer's models it can think with; undefined while they are being read. */
  models?: readonly AgentModel[]
  /** Candidate and current bindings for spawned agents. */
  initialEnv: readonly AgentEnvRow[]
  /** Returns a human-readable error if the enabled env rows are invalid. */
  validateEnv: (rows: readonly AgentEnvRow[]) => string | undefined
  /**
   * Saves the updated agent configuration, holding the dialog while it runs and leaving it open
   * under why if it fails. Resolving `false` says it was not tried (e.g. lost connection).
   */
  onSave: (setup: AgentEditSetup) => Promise<boolean | void>
  /**
   * Deletes the agent, once asked again, holding the dialog while it runs and leaving it open under
   * why if it fails; closes it once done. Resolving `false` says it was not tried. Left out, it
   * cannot be deleted from here.
   */
  onDelete?: () => Promise<boolean | void>
}

const NO_MODEL = '__none__'
const messageOf = (error: unknown) => (error instanceof Error ? error.message : String(error))

const EditAgentContent = ({
  initialName, initialModelId, initialModelName, models, initialEnv, validateEnv, onSave, onDelete, onDone,
}: Omit<EditAgentDialogProps, 'open' | 'onOpenChange'> & { onDone: () => void }) => {
  const [name, setName] = useState(initialName)
  const [modelValue, setModelValue] = useState<string>(initialModelId ?? NO_MODEL)
  const [rows, setRows] = useState<AgentEnvRow[]>(() => initialEnv.map((row) => ({ ...row })))
  const [pending, setPending] = useState(false)
  const [problem, setProblem] = useState<string>()

  const trimmed = name.trim()
  const envProblem = validateEnv(rows)
  const ready = trimmed !== '' && !envProblem && !pending

  // Include the spawner's current model even when it isn't in the viewer's own list (e.g. a
  // collaborator editing a spawner created with the owner's model) so they can rename or edit
  // bindings without being forced to replace the model.
  const modelOptions = models === undefined ? undefined : [
    { id: NO_MODEL, label: 'None (no agent)' },
    ...(initialModelId !== null && !models.some(({ id }) => id === initialModelId)
      ? [{ id: initialModelId, label: initialModelName ? `${initialModelName} (current)` : 'Current model' }]
      : []),
    ...models.map(({ id, name: label }) => ({ id, label })),
  ]

  // All of what it can be given, on or off at once: those still waiting in a chat stay as they are.
  const allOn = rows.every((row) => row.pending || row.enabled)
  const switchAll = () => setRows((current) => current.map((row) => (row.pending ? row : { ...row, enabled: !allOn })))
  const updateRow = (index: number, patch: Partial<AgentEnvRow>) => {
    setRows((current) => current.map((row, i) => (i === index ? { ...row, ...patch } : row)))
  }

  const remove = async () => {
    if (!onDelete || pending) return
    setProblem(undefined)
    setPending(true)
    try {
      if (await onDelete() !== false) onDone()
    } catch (error) {
      setProblem(messageOf(error))
    } finally {
      setPending(false)
    }
  }

  const submit = async () => {
    if (!ready) return
    setProblem(undefined)
    setPending(true)
    const env: Record<string, number> = {}
    for (const row of rows) {
      if (row.enabled && !row.pending) env[row.name.trim()] = row.target
    }
    try {
      const outcome = await onSave({
        displayName: trimmed,
        modelId: modelValue === NO_MODEL ? null : modelValue,
        env,
      })
      if (outcome !== false) onDone()
    } catch (error) {
      setProblem(messageOf(error))
    } finally {
      setPending(false)
    }
  }

  return (
    <form className="contents" onSubmit={(event) => { event.preventDefault(); void submit() }}>
      <header className="flex items-start gap-3 p-6">
        <span aria-hidden="true" className="flex shrink-0"><AgentMark className="size-12 rounded-full" /></span>
        <div className="flex min-h-12 min-w-0 flex-1 flex-col justify-center gap-0.5 leading-snug">
          <Dialog.Title className="text-lg font-medium text-kumo-default">Edit agent</Dialog.Title>
          <Dialog.Description className="text-sm text-kumo-subtle">
            Changes apply to new runs. Past runs stay attached to this agent.
          </Dialog.Description>
        </div>
        <Dialog.Close render={(props) => <Button {...props} variant="ghost" icon={<Cancel01Icon weight="bold" />} aria-label="Close" disabled={pending} className="text-kumo-subtle hover:text-kumo-default focus-visible:text-kumo-default" />} />
      </header>

      <div className="flex min-h-0 flex-col gap-5 overflow-y-auto px-6">
        <TextField label="Name" value={name} onValueChange={setName} placeholder="Inbox helper" disabled={pending} autoFocus />

        <div className="flex items-center justify-between gap-4 max-sm:flex-col max-sm:items-stretch max-sm:gap-2">
          <span className="flex min-w-0 flex-col">
            <span className="text-base/5 text-kumo-default">Thinks with</span>
            <span className="text-sm/5 text-kumo-subtle">Choose “None” to create runs without an AI model.</span>
          </span>
          {modelOptions === undefined
            ? <span role="status" className="appears-late text-sm text-kumo-subtle">Reading your models…</span>
            : <Select aria-label="Model" value={modelValue} onValueChange={setModelValue} options={modelOptions} searchable={modelOptions.length > 8} />}
        </div>

        <section className="flex flex-col gap-2">
          <div className="flex items-end gap-3">
            <div className="flex min-w-0 flex-1 flex-col">
              <h3 className="text-base/5 font-medium text-kumo-default">Agent access</h3>
              <p className="text-sm/5 text-kumo-subtle">Connections and gadgets spawned runs can reach, and the names they see them under.</p>
            </div>
            {rows.some((row) => !row.pending) && (
              <Button variant="ghost" className="shrink-0" disabled={pending} onClick={switchAll}>{allOn ? 'Turn all off' : 'Turn all on'}</Button>
            )}
          </div>
          {rows.length === 0 ? (
            <p className="text-sm/5 text-kumo-subtle">No connections available in this gadget yet.</p>
          ) : (
            <ul className="flex flex-col gap-2 rounded-(--surface-radius) bg-kumo-tint p-3">
              {rows.map((row, index) => (
                <li key={`${row.target}:${index}`} className="flex flex-wrap items-center gap-2.5">
                  <Switch
                    aria-label={`Give spawned agents access to ${row.targetTitle}`}
                    checked={row.enabled}
                    disabled={pending || row.pending}
                    onCheckedChange={(checked) => updateRow(index, { enabled: checked })}
                  />
                  <label className="inline-flex min-w-0 items-center rounded-md bg-kumo-base px-2 py-1 font-mono text-sm text-kumo-default ring-1 ring-kumo-line focus-within:ring-kumo-focus">
                    <span className="text-kumo-subtle">env.</span>
                    <input
                      value={row.name}
                      aria-label={`Binding name for ${row.targetTitle}`}
                      disabled={pending || !row.enabled || row.pending}
                      autoCapitalize="characters"
                      autoComplete="off"
                      spellCheck={false}
                      onChange={(event) => updateRow(index, { name: event.target.value })}
                      className="w-32 min-w-0 appearance-none border-0 bg-transparent p-0 font-mono text-inherit outline-none disabled:text-kumo-subtle max-md:text-[16px]"
                    />
                  </label>
                  <span className="min-w-0 flex-1 truncate text-sm text-kumo-subtle">{row.targetTitle}</span>
                  {row.pending && <Tag className="shrink-0">Waiting in a chat</Tag>}
                </li>
              ))}
            </ul>
          )}
          {envProblem && <p role="alert" className="text-sm text-pretty text-kumo-danger">{envProblem}</p>}
        </section>
      </div>

      <footer className="flex flex-col gap-3 p-6">
        {problem && <Banner title={problem} />}
        <div className="flex items-center justify-end gap-2">
          {/* At the other end from saving, as deleting a gadget is in its settings. */}
          {onDelete && (
            <span className="me-auto">
              <ConfirmMenu
                label="Delete agent"
                title={`Delete “${initialName}”?`}
                description="Gadgets that start it can’t any more. Its past runs stay."
                confirmLabel="Delete"
                side="top"
                align="start"
                disabled={pending}
                onConfirm={() => void remove()}
              />
            </span>
          )}
          <Dialog.Close render={(props) => <Button {...props} disabled={pending}>Cancel</Button>} />
          <Button type="submit" variant="primary" disabled={!ready}>{pending ? 'Saving…' : 'Save changes'}</Button>
        </div>
      </footer>
    </form>
  )
}

/**
 * Editing an existing agent spawner in place: its display name, model, and the connections/gadgets
 * its spawned runs can reach. Keeps the spawner's workpiece ID so historical runs remain attached.
 */
export const EditAgentDialog = ({ open, onOpenChange, ...props }: EditAgentDialogProps) => {
  const [pending, setPending] = useState(false)
  return (
    <Dialog wide open={open} onOpenChange={(next) => { if (!pending) onOpenChange(next) }}>
      <EditAgentContent
        {...props}
        onSave={async (setup) => {
          setPending(true)
          try {
            return await props.onSave(setup)
          } finally {
            setPending(false)
          }
        }}
        onDelete={props.onDelete && (async () => {
          setPending(true)
          try {
            return await props.onDelete!()
          } finally {
            setPending(false)
          }
        })}
        onDone={() => onOpenChange(false)}
      />
    </Dialog>
  )
}
