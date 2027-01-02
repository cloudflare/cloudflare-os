import type { ReactNode } from 'react'
import { Cancel01Icon } from '@/components/icons'
import { Button, Dialog } from '@gadgets/ui'

export type ConfirmChangeDialogProps = {
  /** What is asked, or nothing while nothing is: "Disable “GPT-6”?". */
  title: string | undefined
  /** What doing it does to whatever is in use. */
  description: ReactNode
  /** The button that does it, and what it says while it is done: "Disable", "Disabling…". */
  confirmLabel: string
  pendingLabel: string
  /** It is being done, which holds the dialog. */
  pending: boolean
  onConfirm: () => void
  onCancel: () => void
}

/**
 * Asks before a change to the deployment that breaks what is in use: a gateway model disabled or
 * its ID freed, view-only sharing turned off. A menu's item or a switch cannot grow a question
 * out of itself as a `ConfirmMenu` does. Open while there is a `title`, and held while it is
 * done; why it could not be is said over the part, as the rest is.
 */
export const ConfirmChangeDialog = ({ title, description, confirmLabel, pendingLabel, pending, onConfirm, onCancel }: ConfirmChangeDialogProps) => (
  <Dialog open={title !== undefined} onOpenChange={(open) => { if (!open && !pending) onCancel() }}>
    <header className="flex items-start gap-3 p-6 pb-2">
      <div className="flex min-w-0 flex-1 flex-col gap-1 leading-snug">
        <Dialog.Title className="text-lg font-medium wrap-anywhere text-kumo-default">{title}</Dialog.Title>
        <Dialog.Description className="text-sm text-kumo-subtle">{description}</Dialog.Description>
      </div>
      <Dialog.Close render={(props) => <Button {...props} variant="ghost" icon={<Cancel01Icon weight="bold" />} aria-label="Close" disabled={pending} className="text-kumo-subtle hover:text-kumo-default focus-visible:text-kumo-default" />} />
    </header>
    <footer className="flex justify-end gap-2 p-6 pt-4">
      <Dialog.Close render={(props) => <Button {...props} disabled={pending}>Cancel</Button>} />
      <Button variant="danger" disabled={pending} onClick={onConfirm}>{pending ? pendingLabel : confirmLabel}</Button>
    </footer>
  </Dialog>
)
