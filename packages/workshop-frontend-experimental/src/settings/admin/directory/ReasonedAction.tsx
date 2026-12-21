import { useState, type ReactNode } from 'react'
import { Button } from '@gadgets/ui'
import { useConnectionNotice } from '@/rpc/ConnectionNoticeContext'
import { messageOf } from '../../useAttempt'
import { ReasonDialog } from './ReasonDialog'

export type ReasonedActionProps = {
  /** What the button says: "Restart". */
  label: string
  /** What is asked before it is done: "Restart Roadmap?". */
  title: string
  /** What doing it does, and who hears of it. */
  description: ReactNode
  /** What the reason starts as, such as why the workspace was opened. */
  initialReason?: string
  /** The dialog's button, and what it says while it is done: "Restart", "Restarting…". */
  confirmLabel: string
  pendingLabel: string
  /** Does it, for the reason given. Rejects with why it was not done, which the dialog then says. */
  onConfirm: (reason: string) => Promise<unknown>
}

/**
 * A button for something an admin does to a workspace that the audit log keeps the reason for:
 * it asks why first (`ReasonDialog`), does it for that reason, and holds the dialog open under
 * why where it could not be done. Nothing is tried while the connection is down.
 */
export const ReasonedAction = ({ label, title, description, initialReason, confirmLabel, pendingLabel, onConfirm }: ReasonedActionProps) => {
  const notice = useConnectionNotice()
  const [asking, setAsking] = useState(false)
  const [pending, setPending] = useState(false)
  const [problem, setProblem] = useState<string>()

  const confirm = async (reason: string) => {
    if (notice?.blocked()) return
    setPending(true)
    setProblem(undefined)
    try {
      await onConfirm(reason)
      setAsking(false)
    } catch (error) {
      setProblem(messageOf(error))
    } finally {
      setPending(false)
    }
  }

  return (
    <>
      <Button onClick={() => setAsking(true)}>{label}</Button>
      {asking && (
        <ReasonDialog
          title={title}
          description={description}
          initialReason={initialReason}
          confirmLabel={confirmLabel}
          pendingLabel={pendingLabel}
          pending={pending}
          problem={problem}
          onConfirm={(reason) => void confirm(reason)}
          onCancel={() => {
            setAsking(false)
            setProblem(undefined)
          }}
        />
      )}
    </>
  )
}
