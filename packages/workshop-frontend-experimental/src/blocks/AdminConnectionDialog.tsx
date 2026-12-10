import { useState } from 'react'
import { Cancel01Icon, SecurityCheckIcon } from '@/components/icons'
import { Banner, Button, Dialog } from '@gadgets/ui'

export type AdminConnectionDialogProps = {
  open: boolean
  onOpenChange: (open: boolean) => void
  /** Goes back to choosing what to connect. */
  onBack?: () => void
  /**
   * Adds it, holding the dialog while it does, and leaving it open under why if it cannot.
   * Resolving `false` says it was not tried, as over a lost connection, which leaves the dialog as
   * it was.
   */
  onAdd: () => Promise<boolean | void>
  /** The deployment takes feedback reports, which the connection then reads and asks to write to. */
  feedbackReports: boolean
}

const messageOf = (error: unknown) => (error instanceof Error ? error.message : String(error))

const AdminConnectionContent = ({ onBack, onAdd, feedbackReports, onDone }: Omit<AdminConnectionDialogProps, 'open' | 'onOpenChange'> & { onDone: () => void }) => {
  const [pending, setPending] = useState(false)
  const [problem, setProblem] = useState<string>()

  const add = async () => {
    if (pending) return
    setProblem(undefined)
    setPending(true)
    try {
      if (await onAdd() !== false) onDone()
    } catch (error) {
      setProblem(messageOf(error))
    } finally {
      setPending(false)
    }
  }

  return (
    <>
      <header className="flex items-start gap-3 p-6">
        <span aria-hidden="true" className="grid size-12 shrink-0 place-items-center rounded-full bg-kumo-fill text-kumo-default">
          <SecurityCheckIcon className="size-6" />
        </span>
        <div className="flex min-h-12 min-w-0 flex-1 flex-col justify-center gap-0.5 leading-snug">
          <Dialog.Title className="text-lg font-medium text-kumo-default">Add deployment admin</Dialog.Title>
          <Dialog.Description className="text-sm text-kumo-subtle">This deployment’s admin settings, and writes it can ask for.</Dialog.Description>
        </div>
        <Dialog.Close render={(props) => <Button {...props} variant="ghost" icon={<Cancel01Icon weight="bold" />} aria-label="Close" disabled={pending} className="text-kumo-subtle hover:text-kumo-default focus-visible:text-kumo-default" />} />
      </header>
      <div className="flex min-h-0 grow flex-col gap-4 overflow-y-auto px-6">
        <p className="text-base/5 text-pretty text-kumo-default">
          Agents in this workspace, and the code of any gadget it’s given to, can read this deployment’s settings, users, workspaces and admin audit log{feedbackReports && ', and its feedback reports with their admins-only notes and images,'} as you. They can also ask, as you, for a write to a workspace, which waits for a person to approve it.{feedbackReports && ' They can ask to reply to a report, which waits for a person too, and to add a note, set a status or claim one, which a rule or a chat in Auto mode can approve.'}
        </p>
        <Banner tone="warning" title="Only deployment admins can open the workspace" description="For as long as the workspace has this connection, nobody else it’s shared with can open it." />
      </div>
      <footer className="flex flex-col gap-3 p-6">
        {problem && <Banner title={problem} />}
        <div className="flex items-center justify-end gap-2">
          {onBack && <Button variant="ghost" className="me-auto" disabled={pending} onClick={onBack}>Back</Button>}
          <Dialog.Close render={(props) => <Button {...props} disabled={pending}>Cancel</Button>} />
          <Button variant="primary" disabled={pending} onClick={() => void add()}>{pending ? 'Adding…' : 'Add'}</Button>
        </div>
      </footer>
    </>
  )
}

/**
 * The deployment's built-in admin connection, added to a workspace by its owner, a deployment
 * admin (`newAdminGatekeeper`): what it lets agents and gadgets read and ask for, as them, and
 * that only deployment admins can open the workspace while it has it, said before it is added.
 */
export const AdminConnectionDialog = ({ open, onOpenChange, ...props }: AdminConnectionDialogProps) => (
  <Dialog open={open} onOpenChange={onOpenChange}>
    <AdminConnectionContent {...props} onDone={() => onOpenChange(false)} />
  </Dialog>
)
