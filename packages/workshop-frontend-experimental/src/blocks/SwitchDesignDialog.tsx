import { Cancel01Icon } from '@/components/icons'
import { Button, Dialog } from '@gadgets/ui'

export type SwitchDesignDialogProps = {
  open: boolean
  onConfirm: () => void
  onCancel: () => void
}

/**
 * Asks before going to the classic design while something on this page is still unsent (see
 * `unsentWork`), which the reload that goes there would lose: a draft, its files, code edits.
 */
export const SwitchDesignDialog = ({ open, onConfirm, onCancel }: SwitchDesignDialogProps) => (
  <Dialog open={open} onOpenChange={(next) => { if (!next) onCancel() }}>
    <header className="flex items-start gap-3 p-6 pb-2">
      <div className="flex min-w-0 flex-1 flex-col gap-1 leading-snug">
        <Dialog.Title className="text-lg font-medium text-kumo-default">Switch to the classic design?</Dialog.Title>
        <Dialog.Description className="text-sm text-kumo-subtle">
          What you haven’t sent or saved yet, such as a message you’re writing or code you’ve changed, will be lost.
        </Dialog.Description>
      </div>
      <Dialog.Close render={(props) => <Button {...props} variant="ghost" icon={<Cancel01Icon weight="bold" />} aria-label="Close" className="text-kumo-subtle hover:text-kumo-default focus-visible:text-kumo-default" />} />
    </header>
    <footer className="flex justify-end gap-2 p-6 pt-4">
      <Dialog.Close render={(props) => <Button {...props}>Stay</Button>} />
      <Button variant="danger" onClick={onConfirm}>Switch anyway</Button>
    </footer>
  </Dialog>
)
