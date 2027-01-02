import { useState, type ReactNode } from 'react'
import { MAX_ADMIN_ACCESS_REASON_LENGTH } from '@gadgets/workshop-shared/api'
import { Cancel01Icon } from '@/components/icons'
import { Button, Dialog, TextField } from '@gadgets/ui'

export type ReasonDialogProps = {
  /** What is asked: "Why are you opening Ada Okafor?". */
  title: string
  /** What giving a reason does, and where the reason is kept. */
  description: ReactNode
  /** What the reason starts as, such as the feedback report this was come to from. */
  initialReason?: string
  /** The button that gives it, and what it says while what it is given for is done: "Ask", "Asking…". */
  confirmLabel: string
  pendingLabel?: string
  /** What it was given for is being done, which holds the dialog. */
  pending?: boolean
  /** Why what it was last given for was not done. */
  problem?: string
  /** Given the reason, trimmed, which is never empty nor longer than the deployment takes. */
  onConfirm: (reason: string) => void
  onCancel: () => void
}

/**
 * Asks why, before something the audit log keeps the reason for: opening an account or a
 * workspace, asking to read a workspace's content. Open for as long as it is mounted, so that
 * each asking starts from its own reason, and the field has the focus as it opens.
 */
export const ReasonDialog = ({ title, description, initialReason = '', confirmLabel, pendingLabel = confirmLabel, pending = false, problem, onConfirm, onCancel }: ReasonDialogProps) => {
  const [reason, setReason] = useState(initialReason)
  const trimmed = reason.trim()
  const over = trimmed.length > MAX_ADMIN_ACCESS_REASON_LENGTH
  const ready = trimmed !== '' && !over && !pending

  return (
    <Dialog open onOpenChange={(open) => { if (!open && !pending) onCancel() }}>
      <form
        noValidate
        onSubmit={(event) => {
          event.preventDefault()
          if (ready) onConfirm(trimmed)
        }}
        className="flex min-h-0 flex-col"
      >
        <header className="flex items-start gap-3 p-6 pb-4">
          <div className="flex min-w-0 flex-1 flex-col gap-1 leading-snug">
            <Dialog.Title className="text-lg font-medium wrap-anywhere text-kumo-default">{title}</Dialog.Title>
            <Dialog.Description className="text-sm text-pretty text-kumo-subtle">{description}</Dialog.Description>
          </div>
          <Dialog.Close render={(props) => <Button {...props} type="button" variant="ghost" icon={<Cancel01Icon weight="bold" />} aria-label="Close" disabled={pending} className="text-kumo-subtle hover:text-kumo-default focus-visible:text-kumo-default" />} />
        </header>
        <div className="flex flex-col gap-1.5 px-6">
          <TextField label="Reason" autoFocus rows={3} disabled={pending} value={reason} onValueChange={setReason} invalid={over} />
          {over && (
            <p role="status" className="text-sm text-kumo-danger">
              {trimmed.length} of {MAX_ADMIN_ACCESS_REASON_LENGTH} characters: shorten the reason to go on
            </p>
          )}
          {problem && <p role="alert" className="text-sm wrap-anywhere text-kumo-danger">{problem}</p>}
        </div>
        <footer className="flex justify-end gap-2 p-6 pt-4">
          <Dialog.Close render={(props) => <Button {...props} type="button" disabled={pending}>Cancel</Button>} />
          <Button type="submit" variant="primary" disabled={!ready}>{pending ? pendingLabel : confirmLabel}</Button>
        </footer>
      </form>
    </Dialog>
  )
}
