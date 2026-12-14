import { useMemo, useState, type ReactNode } from 'react'
import { ArrowRight01Icon, Cancel01Icon, PlusSignIcon } from '@/components/icons'
import { Banner, Button, Dialog, TextField } from '@gadgets/ui'
import { ServiceLogo } from '@/components/ServiceLogo'

/** A kind of resource one of the services offers: a GitHub repository, a Google spreadsheet. */
export type ConnectionChoice = {
  key: string
  service: { name: string; logoUrl?: string; color?: string; glyph?: ReactNode }
  /** The kind, as the service names it: "Repository". */
  title: string
  /** What it is, as the service says, under the title. */
  description?: string
  /** The user has an account on the service already. */
  connected: boolean
}

/** A connection the workspace has already, which is given as it is, with nothing more to choose. */
export type ExistingConnection = {
  key: string
  service: ConnectionChoice['service']
  /** What it reaches, as the workspace calls it: "cloudflare/gadgets". */
  title: string
  /** What it goes through, or what it is, under the title. */
  description?: string
}

export type AddConnectionDialogProps = {
  open: boolean
  onOpenChange: (open: boolean) => void
  /** What it is added to, for the line under the title: "this chat". */
  to: string
  /** The one service all of `choices` are of, where that was chosen already: it lists its kinds, under its name. */
  service?: string
  /** What can be connected; none given, it is still being read. */
  choices?: readonly ConnectionChoice[]
  /** Why there is nothing to choose from, when it could not be read. */
  problem?: string
  onChoose: (choice: ConnectionChoice) => void
  /**
   * The connections the workspace has that can be given as they are, listed first: choosing one
   * gives it at once (`onUse`), holding the list while it does and leaving it under why if it
   * cannot. Whoever shows the dialog puts it away once it is given.
   */
  existing?: {
    connections: readonly ExistingConnection[]
    onUse: (connection: ExistingConnection) => Promise<void>
  }
}

const GROUPS = [
  { connected: true, label: 'Your services' },
  { connected: false, label: 'More services' },
] as const

const messageOf = (error: unknown) => (error instanceof Error ? error.message : String(error))

const ROW = 'group flex w-full cursor-pointer items-center gap-3 rounded-2xl p-3 text-left text-base hover:bg-kumo-contrast/5 focus-visible:bg-kumo-contrast/5 disabled:cursor-default disabled:opacity-50 disabled:hover:bg-transparent'

// What the dialog holds, which is only there while it is open: what is typed starts over each time.
const AddConnectionContent = ({ to, service: only, choices, problem, onChoose, existing }: Omit<AddConnectionDialogProps, 'open' | 'onOpenChange'>) => {
  const [query, setQuery] = useState('')
  // The one of the workspace's being given, by its key, and why the last was not.
  const [using, setUsing] = useState<string>()
  const [refused, setRefused] = useState<string>()
  const words = useMemo(() => query.toLowerCase().split(/\s+/).filter(Boolean), [query])
  const found = useMemo(
    () => choices?.filter(({ service, title }) => words.every((word) => `${service.name} ${title}`.toLowerCase().includes(word))),
    [choices, words],
  )
  const here = useMemo(
    () => (existing?.connections ?? []).filter(({ service, title, description }) => words.every((word) => `${service.name} ${title} ${description ?? ''}`.toLowerCase().includes(word))),
    [existing, words],
  )

  const use = async (connection: ExistingConnection) => {
    if (!existing || using !== undefined) return
    setRefused(undefined)
    setUsing(connection.key)
    try {
      await existing.onUse(connection)
    } catch (error) {
      setRefused(`Couldn’t add ${connection.title}: ${messageOf(error)}`)
    } finally {
      setUsing(undefined)
    }
  }

  return (
    <>
      <header className="flex items-start gap-3 p-6 pb-5">
        <div className="flex min-w-0 flex-1 flex-col gap-0.5 leading-snug">
          <Dialog.Title className="text-lg font-medium text-kumo-default">{only ? `Add from ${only}` : 'Add a connection'}</Dialog.Title>
          <Dialog.Description className="text-sm text-kumo-subtle">Choose what {to} can use. You pick which one next, in the service’s own form.</Dialog.Description>
        </div>
        <Dialog.Close render={(props) => <Button {...props} variant="ghost" icon={<Cancel01Icon weight="bold" />} aria-label="Close" className="text-kumo-subtle hover:text-kumo-default focus-visible:text-kumo-default" />} />
      </header>
      <div className="px-6 pb-3">
        <TextField aria-label={only ? `Find in ${only}` : 'Find a service'} type="search" placeholder={only ? `Find in ${only}` : 'Find a service'} value={query} onValueChange={setQuery} autoFocus />
      </div>
      <div className="flex min-h-0 grow flex-col gap-4 overflow-y-auto px-4 pb-4">
        {refused && <div className="px-2"><Banner title={refused} /></div>}
        {problem && <p role="alert" className="px-2 text-base/5 text-kumo-danger">{problem}</p>}
        {!problem && found === undefined && <p role="status" className="appears-late px-2 text-base text-kumo-subtle">Reading your services…</p>}
        {found?.length === 0 && here.length === 0 && (
          <p className="px-2 text-base text-kumo-subtle">{query.trim() ? `Nothing called “${query.trim()}” can be connected.` : 'Nothing can be connected here yet.'}</p>
        )}
        {here.length > 0 && (
          <section aria-label="In this workspace" className="flex flex-col">
            <h3 className="px-3 pb-1 text-sm font-medium text-kumo-subtle">In this workspace</h3>
            {here.map((connection) => (
              // Given as it is, so it ends in a plus rather than in where it goes on to.
              <button key={connection.key} type="button" disabled={using !== undefined} onClick={() => void use(connection)} className={ROW}>
                <ServiceLogo name={connection.service.name} src={connection.service.logoUrl} glyph={connection.service.glyph} color={connection.service.color} small />
                <span className="flex min-w-0 flex-1 flex-col leading-snug">
                  <span className="truncate font-medium text-kumo-default">{connection.title}</span>
                  {connection.description && <span className="truncate text-kumo-subtle">{connection.description}</span>}
                </span>
                {using === connection.key
                  ? <span role="status" className="shrink-0 text-sm text-kumo-subtle">Adding…</span>
                  : <PlusSignIcon aria-hidden="true" weight="bold" className="size-3.5 shrink-0 text-kumo-subtle" />}
              </button>
            ))}
          </section>
        )}
        {GROUPS.map(({ connected, label }) => {
          const rows = found?.filter((choice) => choice.connected === connected) ?? []
          if (rows.length === 0) return null
          return (
            <section key={label} aria-label={label} className="flex flex-col">
              {/* One service's kinds are all its own, under its name already. */}
              {!only && <h3 className="px-3 pb-1 text-sm font-medium text-kumo-subtle">{label}</h3>}
              {rows.map((choice) => (
                // As a service is a row on the Connections page: all of it a button, with where it goes at its end.
                <button
                  key={choice.key}
                  type="button"
                  disabled={using !== undefined}
                  onClick={() => onChoose(choice)}
                  className={ROW}
                >
                  <ServiceLogo name={choice.service.name} src={choice.service.logoUrl} glyph={choice.service.glyph} color={choice.service.color} small />
                  <span className="flex min-w-0 flex-1 flex-col leading-snug">
                    <span className="truncate font-medium text-kumo-default">{choice.title}</span>
                    <span className="truncate text-kumo-subtle">{only ? choice.description : choice.description ? `${choice.service.name} · ${choice.description}` : choice.service.name}</span>
                  </span>
                  <ArrowRight01Icon aria-hidden="true" weight="bold" className="size-3.5 shrink-0 text-kumo-subtle transition-transform duration-150 group-hover:translate-x-0.5 motion-reduce:transition-none" />
                </button>
              ))}
            </section>
          )
        })}
      </div>
    </>
  )
}

/**
 * The first step of adding a connection to a chat: what to connect, as each kind of resource the
 * services offer (a repository, a spreadsheet), those the user has an account on first, found by
 * service or kind as typed; or the kinds of the one service chosen already (`service`). Choosing
 * one goes on to the service's own form for which (`SetUpConnectionDialog`). Where it is added to
 * something in a workspace that has connections already (`existing`), those are listed first, and
 * choosing one gives it as it is.
 */
export const AddConnectionDialog = ({ open, onOpenChange, ...props }: AddConnectionDialogProps) => (
  <Dialog open={open} onOpenChange={onOpenChange}>
    <AddConnectionContent {...props} />
  </Dialog>
)
