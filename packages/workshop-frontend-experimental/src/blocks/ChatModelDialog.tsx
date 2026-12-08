import { useState } from 'react'
import { AiMagicIcon, Cancel01Icon } from '@/components/icons'
import { Banner, Button, Dialog, Select } from '@gadgets/ui'
import type { ModelChoice } from './ModelBindingDialog'

export type ChatModelDialogProps = {
  open: boolean
  onOpenChange: (open: boolean) => void
  /** Why the chat's agent asked for one, in its own words. Left out where the user chose to add one. */
  reason?: string
  /** The models it can be; none given, they are still being read. */
  models?: readonly ModelChoice[]
  /** The one kind it may be, as the agent asked for: only those models are offered. */
  only?: ModelChoice['kind']
  /** The models it may be could not be read, which it says, rather than that there are none. */
  unread?: boolean
  /**
   * The models shown were read over a connection since lost, and are being read again over its
   * replacement: they stay shown, but none is added until they are, as one may be gone since.
   */
  stale?: boolean
  /** The model it starts on, the user's default. */
  initialModel?: string
  /** Goes back to choosing what to connect. */
  onBack?: () => void
  /**
   * Adds it, holding the dialog while it does, and leaving it open under why if it cannot.
   * Resolving `false` says it was not tried, as over a lost connection, which leaves the dialog as
   * it was.
   */
  onAdd: (modelId: string) => Promise<boolean | void>
}

const messageOf = (error: unknown) => (error instanceof Error ? error.message : String(error))

const ChatModelContent = ({ reason, models: all, only, unread = false, stale = false, initialModel, onBack, onAdd, onDone }: Omit<ChatModelDialogProps, 'open' | 'onOpenChange'> & { onDone: () => void }) => {
  const models = only ? all?.filter(({ kind }) => kind === only) : all
  const [chosen, setChosen] = useState<string>()
  const [pending, setPending] = useState(false)
  const [problem, setProblem] = useState<string>()
  // What was chosen, while it is still offered: the models read again may have lost it, which is
  // chosen again rather than replaced unseen.
  const modelId = chosen !== undefined
    ? (models?.some(({ id }) => id === chosen) ? chosen : undefined)
    : models?.some(({ id }) => id === initialModel) ? initialModel : models?.[0]?.id

  const submit = async () => {
    if (!modelId || pending || stale) return
    setProblem(undefined)
    setPending(true)
    try {
      if (await onAdd(modelId) !== false) onDone()
    } catch (error) {
      setProblem(messageOf(error))
    } finally {
      setPending(false)
    }
  }

  return (
    <form className="contents" onSubmit={(event) => { event.preventDefault(); void submit() }}>
      <header className="flex items-start gap-3 p-6">
        <span aria-hidden="true" className="grid size-12 shrink-0 place-items-center rounded-full bg-kumo-fill text-kumo-default">
          <AiMagicIcon className="size-6" />
        </span>
        <div className="flex min-h-12 min-w-0 flex-1 flex-col justify-center gap-0.5 leading-snug">
          <Dialog.Title className="text-lg font-medium text-kumo-default">Add an AI model</Dialog.Title>
          <Dialog.Description className="text-sm text-kumo-subtle">The agent can give it to a gadget, whose code can then write text or decide things with it.</Dialog.Description>
        </div>
        <Dialog.Close render={(props) => <Button {...props} variant="ghost" icon={<Cancel01Icon weight="bold" />} aria-label="Close" disabled={pending} className="text-kumo-subtle hover:text-kumo-default focus-visible:text-kumo-default" />} />
      </header>
      <div className="flex min-h-0 grow flex-col gap-5 overflow-y-auto px-6">
        {reason && <blockquote className="rounded-(--surface-radius) bg-kumo-tint px-4 py-3 text-base/5 text-kumo-default">{reason}</blockquote>}
        <div className="flex items-center justify-between gap-4 max-sm:flex-col max-sm:items-stretch max-sm:gap-2">
          <span className="text-base/5 text-kumo-default">Model</span>
          {models === undefined
            ? <span role="status" className="appears-late text-sm text-kumo-subtle">Reading your models…</span>
            // Opening it again reads them again.
            : unread
            ? <span role="status" className="text-sm text-kumo-subtle">Couldn’t read your models. Close this and open it again to retry.</span>
            // Settings here add only language models, so they are no help with a decision model.
            : models.length === 0
            ? <span className="text-sm text-kumo-subtle">{only === 'decision' ? 'You have no decision models.' : only === 'language' ? 'You have no language models. Add one in your settings.' : 'No models yet. Add one in your settings.'}</span>
            : (
                <Select
                  aria-label="Model"
                  value={modelId ?? ''}
                  onValueChange={setChosen}
                  // A decision model says so: its name alone could be either.
                  options={models.map(({ id, name, kind }) => ({ id, label: kind === 'decision' ? `${name} · decides` : name }))}
                  searchable={models.length > 8}
                />
              )}
        </div>
        {/* The agent that asked knows already. */}
        {!reason && <p className="text-sm/5 text-kumo-subtle">Say in your message what the gadget should do with it, such as “summarize each note with this”.</p>}
      </div>
      <footer className="flex flex-col gap-3 p-6">
        {problem && <Banner title={problem} />}
        <div className="flex items-center justify-end gap-2">
          {onBack && <Button variant="ghost" className="me-auto" disabled={pending} onClick={onBack}>Back</Button>}
          <Dialog.Close render={(props) => <Button {...props} disabled={pending}>Cancel</Button>} />
          <Button type="submit" variant="primary" disabled={!modelId || pending || stale}>{pending ? 'Adding…' : 'Add'}</Button>
        </div>
      </footer>
    </form>
  )
}

/**
 * One of the user's models, added to a chat as a connection (`newAiModelGatekeeper`), which the
 * chat's agent can then give to a gadget (its `setGadgetBinding`), as main's Workshop offered.
 */
export const ChatModelDialog = ({ open, onOpenChange, ...props }: ChatModelDialogProps) => (
  <Dialog open={open} onOpenChange={onOpenChange}>
    <ChatModelContent {...props} onDone={() => onOpenChange(false)} />
  </Dialog>
)
