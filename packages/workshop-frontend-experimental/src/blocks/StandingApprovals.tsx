import { Fragment, useState } from 'react'
import { Cancel01Icon, PlusSignIcon } from '@/components/icons'
import { Button, Dialog, DropdownMenu, SettingRow, SettingsGroup } from '@gadgets/ui'

/** One kind of action on one connection, as it is listed and offered here. */
export type StandingApprovalKind = {
  key: string
  /** What the kind is called: "Post a message". */
  label: string
  /** What its connection is called, or nothing for one the workspace no longer has. */
  connection: string
}

export type StandingApprovalsProps = {
  /**
   * What is approved without asking, or undefined while it is read. One that is `orphaned` is of a
   * kind nothing in the workspace offers any more, and one `pending` is being switched.
   */
  approved?: (StandingApprovalKind & { orphaned?: boolean; pending?: boolean })[]
  /** What could be approved and is not, under the connection each is on. With none, there is no way to add one. */
  offers?: { key: string; connection: string; kinds: StandingApprovalKind[] }[]
  /** Why it could not be read, said in place of the list, with the way to try again. */
  failure?: { message: string; onRetry: () => void }
  /** The workspace has read sensitive data: nothing is approved without asking while it has, so nothing more is offered. */
  restricted?: boolean
  /** What was asked for and could not be done, over the list. */
  problem?: string
  /** Approves a kind from now on, once the user has said they mean it. */
  onApprove: (key: string) => void
  /** Makes one that is approved ask again. */
  onStop: (key: string) => void
}

const connectionOf = ({ connection }: { connection: string }) => connection || 'Unnamed connection'

/**
 * What a workspace approves without asking, as a `SettingsGroup`: each kind with Stop, which makes
 * it ask again, and across from the title the way to approve another ahead of any request, a
 * button that opens in place to what could be approved, under the connection each is on. Choosing
 * one asks first, as it lets a whole kind of action through from then on. A workspace that has
 * read sensitive data approves nothing by itself, so it offers no more, and says why; what was
 * approved before can still be stopped.
 *
 * A rule is used only for what a chat in Review mode does, where the action is one that may go
 * without a person (`Overseer.setAutoApprovedActionKind()`), and the words here say so. A chat in
 * Auto mode and what a gadget does outside a chat go by rules of their own, which one here does
 * not change: Stop is not to be read as making those ask.
 */
export const StandingApprovals = ({ approved, offers = [], failure, restricted = false, problem, onApprove, onStop }: StandingApprovalsProps) => {
  // The kind asked about, kept while its question closes, so that its words do not go before it has.
  const [asked, setAsked] = useState<StandingApprovalKind>()
  const [asking, setAsking] = useState(false)

  return (
    <>
      <SettingsGroup
        title="Always approved"
        description={restricted
          ? 'This workspace has read sensitive data, so every action asks first. What was approved before doesn’t apply while it has, and can still be stopped.'
          : 'What chats in Review mode may do in this workspace without asking first. Stop one and they ask again. Nothing here changes a chat in Auto mode, or what a gadget does outside a chat.'}
        action={!restricted && offers.length > 0 && (
          <DropdownMenu icon={PlusSignIcon} label="Always approve" inPlace align="end">
            {offers.map((group) => (
              <Fragment key={group.key}>
                <DropdownMenu.Label>{connectionOf(group)}</DropdownMenu.Label>
                {group.kinds.map((kind) => (
                  <DropdownMenu.Item
                    key={kind.key}
                    label={kind.label}
                    onSelect={() => {
                      setAsked(kind)
                      setAsking(true)
                    }}
                  >
                    {kind.label}
                    {/* Two connections may offer a kind of one name, told apart by the line they are under. */}
                    <span className="sr-only"> on {connectionOf(kind)}</span>
                  </DropdownMenu.Item>
                ))}
              </Fragment>
            ))}
          </DropdownMenu>
        )}
      >
        {problem && <p role="alert" className="py-4 text-kumo-danger">{problem}</p>}
        {!approved && !failure && <p role="status" className="appears-late py-4 text-kumo-subtle">Loading…</p>}
        {failure && (
          <SettingRow title="Couldn’t read what is approved" description={failure.message}>
            <Button onClick={failure.onRetry}>Try again</Button>
          </SettingRow>
        )}
        {approved?.length === 0 && <p className="py-4 text-kumo-subtle">Nothing. Chats in Review mode ask before every action.</p>}
        {approved?.map((approval) => (
          <SettingRow
            key={approval.key}
            title={approval.label}
            description={approval.orphaned ? 'Through a connection this workspace no longer offers it from' : approval.connection}
          >
            <Button
              aria-label={`Stop approving ${approval.label}${approval.connection ? ` on ${approval.connection}` : ''}`}
              disabled={approval.pending}
              onClick={() => onStop(approval.key)}
            >
              Stop
            </Button>
          </SettingRow>
        ))}
      </SettingsGroup>
      <Dialog open={asking} onOpenChange={setAsking}>
        <header className="flex items-start gap-3 p-6 pb-2">
          <div className="flex min-w-0 flex-1 flex-col gap-1 leading-snug">
            <Dialog.Title className="text-lg font-medium wrap-anywhere text-kumo-default">Always approve “{asked?.label}”?</Dialog.Title>
            <Dialog.Description className="text-sm text-pretty text-kumo-subtle">
              From now on, chats in Review mode may do this {asked?.connection ? `on ${asked.connection}` : 'through its connection'} without asking first. Stop it here to have them ask again. It changes nothing for a chat in Auto mode, or for what a gadget does outside a chat.
            </Dialog.Description>
          </div>
          <Dialog.Close render={(props) => <Button {...props} variant="ghost" icon={<Cancel01Icon weight="bold" />} aria-label="Close" className="text-kumo-subtle hover:text-kumo-default focus-visible:text-kumo-default" />} />
        </header>
        <footer className="flex justify-end gap-2 p-6 pt-4">
          <Dialog.Close render={(props) => <Button {...props}>Cancel</Button>} />
          <Button
            variant="primary"
            onClick={() => {
              setAsking(false)
              if (asked) onApprove(asked.key)
            }}
          >
            Always approve
          </Button>
        </footer>
      </Dialog>
    </>
  )
}
