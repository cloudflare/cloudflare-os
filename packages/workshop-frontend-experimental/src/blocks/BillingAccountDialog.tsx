import { useState } from 'react'
import { Banner, Button, Dialog, Select } from '@gadgets/ui'
import { usePending, type ActionResult } from './usePending'

/** A Cloudflare account a connection can bill. */
export type BillingAccount = { id: string; name: string }

export type BillingAccountDialogProps = {
  open: boolean
  /** The accounts the connection can bill, one of which is chosen. */
  accounts: ReadonlyArray<BillingAccount>
  /** Bills this account. Rejects with why it could not be. */
  onChoose: (accountId: string) => ActionResult
  /** Reads the accounts again, where there were none to choose from. */
  onRetry: () => void
  /** Puts it away for now, which is only offered with none to choose from. */
  onDismiss: () => void
}

const messageOf = (error: unknown) => (error instanceof Error ? error.message : String(error))

// What the dialog holds, which is only there while it is open: what was chosen and why the last try failed start over each time.
const BillingAccountContent = ({ accounts, onChoose, onRetry, onDismiss }: Omit<BillingAccountDialogProps, 'open'>) => {
  const [pending, run] = usePending()
  // None to begin with: which account pays is the user's to say, not the first one listed.
  const [chosen, setChosen] = useState('')
  const [tried, setTried] = useState(false)
  const [problem, setProblem] = useState<string>()
  // One that is no longer listed is no longer chosen.
  const account = accounts.find(({ id }) => id === chosen)
  const save = () => {
    setTried(true)
    if (!account || pending) return
    setProblem(undefined)
    run(async () => {
      try {
        await onChoose(account.id)
      } catch (error) {
        setProblem(messageOf(error))
      }
    })
  }

  return (
    <>
      <header className="flex flex-col gap-1 p-6 pb-5 leading-snug">
        <Dialog.Title className="text-lg font-medium text-kumo-default">Choose a Cloudflare account to bill</Dialog.Title>
        <Dialog.Description className="text-sm text-pretty text-kumo-subtle">
          Your Cloudflare connection has access to more than one account. Choose the one whose AI
          Gateway credits are billed for usage beyond your free requests.
        </Dialog.Description>
      </header>
      <div className="flex flex-col gap-1.5 px-6">
        {accounts.length > 0 ? (
          <>
            <div className="flex items-center justify-between gap-4">
              <span className="text-sm font-medium text-kumo-default">Billing account</span>
              <Select
                aria-label="Billing account"
                value={account?.id ?? ''}
                placeholder="Select account"
                searchable={accounts.length > 8}
                options={accounts.map(({ id, name }) => ({ id, label: name }))}
                onValueChange={setChosen}
              />
            </div>
            {tried && !account && <p role="alert" className="text-sm text-pretty text-kumo-danger">Choose the account to bill.</p>}
          </>
        ) : (
          <p className="text-sm text-kumo-subtle">No accounts are available on this connection.</p>
        )}
      </div>
      <footer className="flex flex-col gap-3 p-6">
        {problem && <Banner title="Couldn’t choose that account" description={problem} />}
        <div className="flex flex-wrap justify-end gap-2">
          {accounts.length > 0 ? (
            <Button variant="primary" disabled={pending} onClick={save}>{pending ? 'Saving…' : 'Bill this account'}</Button>
          ) : (
            // With nothing to choose from it would only be in the way: put away, it asks again the next time the accounts are read.
            <>
              <Button onClick={onDismiss}>Not now</Button>
              <Button variant="primary" onClick={onRetry}>Try again</Button>
            </>
          )}
        </div>
      </footer>
    </>
  )
}

/**
 * Asks which Cloudflare account to bill, of the several a connection has, over whatever page the
 * user is on, as the old app's does: usage beyond the free requests cannot be billed until one is
 * chosen, so there is no way round it but choosing. Escape and a click beside it do nothing while
 * there is an account to choose; with none, it can be put away or the accounts read again. It
 * comes up by itself, over whatever was being typed, so nothing is chosen by a key pressed as it
 * does: an account is picked, and then said to be the one.
 */
export const BillingAccountDialog = ({ open, ...content }: BillingAccountDialogProps) => (
  <Dialog open={open} onOpenChange={(next) => { if (!next && content.accounts.length === 0) content.onDismiss() }}>
    <BillingAccountContent {...content} />
  </Dialog>
)
