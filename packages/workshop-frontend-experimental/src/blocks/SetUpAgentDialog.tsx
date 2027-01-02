import { useState } from 'react'
import { AppWindowIcon, Brain03Icon, Cancel01Icon, SecurityCheckIcon } from '@/components/icons'
import { Banner, Button, Dialog, Select, Switch, TextField } from '@gadgets/ui'
import { ServiceLogo } from '@/components/ServiceLogo'
import { accessGiven, accessRows, type AccessChange } from './agentAccessRows'
import { AgentMark } from './AgentMark'

/** A model an agent can think with. */
export type AgentModel = { id: string; name: string }

/**
 * Something an agent can be given, for its runs to use: one of its workspace's connections, or
 * the app it is made for.
 */
export type AgentAccessChoice = {
  /** Its id in the workspace, which tells it from the others. */
  id: number
  /** What it reaches, as the workspace calls it: a repository, a mailbox, the app's title. */
  title: string
  /** What it goes through, or what it is: "GitHub", "AI model", "This app". */
  detail?: string
  /** What it is, where it is not a service's: the app itself, another agent, a model, the admin connection. */
  kind?: 'app' | 'agent' | 'model' | 'admin'
  /** The service it goes through, whose logo it is drawn with. */
  service?: { name: string; logoUrl?: string; color?: string }
  /** The name its runs' code knows it by (`env.NAME`), unless another is typed. */
  name: string
  /** It is given unless it is switched off, rather than left out unless it is switched on. */
  given?: boolean
}

/** What setting up an agent chose. */
export type AgentSetup = {
  name: string
  /** The model it thinks with. */
  modelId: string
  /** What it is given, each by the name its runs' code knows it by. None where nothing was offered or chosen. */
  access: { id: number; name: string }[]
  /** Whether its runs can fetch web pages (`AgentSpawnerConfig.webAccess`). */
  webAccess: boolean
}

export type SetUpAgentDialogProps = {
  open: boolean
  onOpenChange: (open: boolean) => void
  /** Why the chat's agent asked for it, in its own words. Left out where the user chose to add one. */
  reason?: string
  /** The models it can think with; none given, they are still being read. */
  models?: readonly AgentModel[]
  /** The model it starts on: the one the user's messages are answered by. */
  initialModel?: string
  /**
   * What it can be given: each with a switch, and, for those who build on the app (`showsNames`),
   * the name its runs' code knows it by. Left out, or with none, it starts with access to nothing.
   */
  access?: {
    /** What there is to give; none given, it is still being read. */
    choices?: readonly AgentAccessChoice[]
    /** Why its runs' code could not know one by `name`, among the names of the others given (`taken`), or nothing where it could. */
    nameProblem: (name: string, taken: readonly string[]) => string | undefined
    /** Developer mode: each shows, and is renamed by, the name its runs' code knows it by. */
    showsNames?: boolean
  }
  /** Goes back to choosing what to connect, where it was chosen from there. */
  onBack?: () => void
  /** Sets it up, holding the dialog while it does, and leaving it open under why if it cannot. */
  onSetUp: (setup: AgentSetup) => Promise<void>
}

const messageOf = (error: unknown) => (error instanceof Error ? error.message : String(error))

// What one of them is drawn with: its service's logo, or what it is where it is the app's own.
const AccessMark = ({ title, kind, service }: Pick<AgentAccessChoice, 'title' | 'kind' | 'service'>) =>
  kind === 'agent' ? <span aria-hidden="true" className="flex shrink-0"><AgentMark /></span>
    : kind === undefined ? <ServiceLogo name={service?.name ?? title} src={service?.logoUrl} color={service?.color} small />
      : (
          <span aria-hidden="true" className="grid size-10 shrink-0 place-items-center rounded-xl bg-kumo-base text-kumo-subtle ring-1 ring-kumo-line">
            {kind === 'app' ? <AppWindowIcon className="size-5" /> : kind === 'model' ? <Brain03Icon className="size-5" /> : <SecurityCheckIcon className="size-5" />}
          </span>
        )

// What the dialog holds, which is only there while it is open: what is typed starts over each time.
const SetUpAgentContent = ({ reason, models, initialModel, access, onBack, onSetUp, onDone }: Omit<SetUpAgentDialogProps, 'open' | 'onOpenChange'> & {
  onDone: () => void
}) => {
  const [name, setName] = useState('')
  const [model, setModel] = useState<string>()
  // What was changed of what it can be given, by id: whether it is, and the name typed for it.
  const [changed, setChanged] = useState<Record<number, AccessChange>>({})
  const [webAccess, setWebAccess] = useState(true)
  const [pending, setPending] = useState(false)
  const [problem, setProblem] = useState<string>()
  const modelId = model ?? (models?.some(({ id }) => id === initialModel) ? initialModel : models?.[0]?.id)
  const trimmed = name.trim()

  const rows = access?.choices ? accessRows(access.choices, changed, access.nameProblem) : []
  const reading = access !== undefined && access.choices === undefined
  const ready = trimmed !== '' && modelId !== undefined && !pending && !reading && !rows.some(({ problem: wrong }) => wrong)
  const change = (id: number, next: AccessChange) => setChanged((current) => ({ ...current, [id]: { ...current[id], ...next } }))

  const submit = async () => {
    if (!ready) return
    setProblem(undefined)
    setPending(true)
    try {
      await onSetUp({ name: trimmed, modelId, access: accessGiven(rows), webAccess })
      onDone()
    } catch (error) {
      setProblem(messageOf(error))
    } finally {
      setPending(false)
    }
  }

  return (
    <form className="contents" onSubmit={(event) => { event.preventDefault(); void submit() }}>
      <header className="flex items-start gap-3 p-6">
        {/* As an agent is drawn everywhere it is listed: the Workshop's cloud. */}
        <span aria-hidden="true" className="flex shrink-0"><AgentMark className="size-12 rounded-full" /></span>
        <div className="flex min-h-12 min-w-0 flex-1 flex-col justify-center gap-0.5 leading-snug">
          <Dialog.Title className="text-lg font-medium text-kumo-default">Set up an agent</Dialog.Title>
          <Dialog.Description className="text-sm text-kumo-subtle">It works on its own whenever it’s called on, each run a chat of its own.</Dialog.Description>
        </div>
        <Dialog.Close render={(props) => <Button {...props} variant="ghost" icon={<Cancel01Icon weight="bold" />} aria-label="Close" disabled={pending} className="text-kumo-subtle hover:text-kumo-default focus-visible:text-kumo-default" />} />
      </header>

      <div className="flex min-h-0 grow flex-col gap-5 overflow-y-auto px-6">
        {reason && <blockquote className="rounded-(--surface-radius) bg-kumo-tint px-4 py-3 text-base/5 text-kumo-default">{reason}</blockquote>}
        <TextField label="Name" value={name} onValueChange={setName} placeholder="Inbox helper" disabled={pending} autoFocus />
        <div className="flex items-center justify-between gap-4">
          <span className="flex flex-col">
            <span className="text-base/5 text-kumo-default">Thinks with</span>
            <span className="text-sm/5 text-kumo-subtle">Its runs use your model.</span>
          </span>
          {models === undefined
            ? <span role="status" className="appears-late text-sm text-kumo-subtle">Reading your models…</span>
            : <Select aria-label="Model" value={modelId ?? ''} onValueChange={setModel} options={models.map(({ id, name: label }) => ({ id, label }))} placeholder="No models" />}
        </div>
        <div className="flex items-center justify-between gap-4">
          <span className="flex flex-col">
            <span className="text-base/5 text-kumo-default">Web access</span>
            <span className="text-sm/5 text-kumo-subtle">When off, new runs can’t fetch web pages themselves. Their connections and gadgets still can, and runs already started keep their setting.</span>
          </span>
          <Switch aria-label="Web access" checked={webAccess} disabled={pending} onCheckedChange={setWebAccess} />
        </div>
        {reading ? <p role="status" className="appears-late text-sm/5 text-kumo-subtle">Reading what it can use…</p>
          : rows.length === 0 ? <p className="text-sm/5 text-kumo-subtle">It starts with access to nothing. What the chat gives it later, it can use.</p>
            : (
                <div className="flex shrink-0 flex-col gap-2">
                  <span className="flex flex-col">
                    <span className="text-base/5 text-kumo-default">Can use</span>
                    <span className="text-sm/5 text-kumo-subtle">What its runs can reach. A chat can give it more later.</span>
                  </span>
                  {/* One surface for them all, as what a service gives access to is listed: no taller than a few of them, the rest scrolled to. */}
                  <ul aria-label="What it can use" className="scrollbar-shown flex max-h-60 flex-col overflow-y-auto overscroll-contain rounded-(--surface-radius) bg-kumo-tint px-4 py-1">
                    {rows.map((row) => {
                      const wrong = row.problem
                      return (
                        <li key={row.id} className="flex shrink-0 items-center gap-3 border-t border-kumo-line py-3 first:border-t-0">
                          <AccessMark title={row.title} kind={row.kind} service={row.service} />
                          <div className="flex min-w-0 flex-1 flex-col gap-0.5 leading-snug">
                            <span className="truncate font-medium text-kumo-default">{row.title}</span>
                            <span className="flex min-w-0 items-center gap-1.5 text-sm text-kumo-subtle">
                              {access?.showsNames && row.given && (
                                // As a binding's name is drawn and typed where a gadget lists it: all of `env.NAME` the token.
                                <label className="inline-flex min-w-0 shrink cursor-text items-center rounded-md bg-kumo-fill px-1.5 py-px font-mono text-[0.85em] text-kumo-default ring-1 ring-transparent hover:ring-kumo-line has-focus:bg-kumo-base has-focus:ring-kumo-line has-aria-invalid:text-kumo-danger has-aria-invalid:ring-kumo-danger">
                                  <span className="text-kumo-subtle">env.</span>
                                  <input
                                    value={row.name}
                                    aria-label={`Name of ${row.title} in its runs’ code`}
                                    aria-invalid={wrong !== undefined || undefined}
                                    autoCapitalize="characters"
                                    autoComplete="off"
                                    spellCheck={false}
                                    disabled={pending}
                                    // Where `field-sizing` is not supported, about as wide as what is in it.
                                    size={Math.max(row.name.length, 1)}
                                    onChange={(event) => change(row.id, { name: event.target.value })}
                                    // 16px at least on a narrow screen, or iOS zooms the page in on it.
                                    className="field-sizing-content min-w-0 appearance-none border-0 bg-transparent p-0 font-mono text-inherit outline-none max-md:text-[16px]"
                                  />
                                </label>
                              )}
                              {row.detail && <span className="min-w-0 truncate">{row.detail}</span>}
                            </span>
                            {wrong && <span role="alert" className="text-sm text-pretty text-kumo-danger">{wrong}</span>}
                          </div>
                          <Switch aria-label={`Let it use ${row.title}`} checked={row.given} disabled={pending} onCheckedChange={(on) => change(row.id, { given: on })} />
                        </li>
                      )
                    })}
                  </ul>
                </div>
              )}
      </div>

      <footer className="flex flex-col gap-3 p-6">
        {problem && <Banner title={problem} />}
        <div className="flex items-center justify-end gap-2">
          {onBack && <Button variant="ghost" className="me-auto" disabled={pending} onClick={onBack}>Back</Button>}
          <Dialog.Close render={(props) => <Button {...props} disabled={pending}>Cancel</Button>} />
          <Button type="submit" variant="primary" disabled={!ready}>{pending ? 'Setting up…' : 'Set up agent'}</Button>
        </div>
      </footer>
    </form>
  )
}

/**
 * Setting up an agent, which a chat asked for or the user chose to add: one that works on its own each time it is called on, by a
 * gadget, a schedule or the chat, each run a chat of its own. It is named, given a model to
 * think with, and given what its runs can use (`access`): each of its workspace's connections, and
 * the app it is made for, with a switch, and in developer mode the name its code knows each by.
 * With nothing to give, it says it starts with access to nothing.
 */
export const SetUpAgentDialog = ({ open, onOpenChange, ...props }: SetUpAgentDialogProps) => {
  const [pending, setPending] = useState(false)
  return (
    <Dialog open={open} onOpenChange={(next) => { if (!pending) onOpenChange(next) }}>
      <SetUpAgentContent
        {...props}
        onSetUp={async (setup) => {
          setPending(true)
          try {
            await props.onSetUp(setup)
          } finally {
            setPending(false)
          }
        }}
        onDone={() => onOpenChange(false)}
      />
    </Dialog>
  )
}
