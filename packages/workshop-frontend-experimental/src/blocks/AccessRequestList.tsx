import { Button, DropdownMenu, formatActivity, ListGroup, MemberListItem } from '@gadgets/ui'

/** Someone who asked for access, as the list shows them. */
export type AccessRequestRow = {
  /** Their account (`profile.id`), which deciding names them by, and which tells apart two of one name. */
  id: string
  name: string
  /** What they wrote, if anything. */
  message?: string
  requested: Date
  /** What they hold already, as the list says it: "Can use 1 gadget". */
  holds?: string
}

/** What approving can give, where there is a choice: a gadget's use, or only a view of it. */
export type ApproveChoice<Access extends string> = { value: Access; label: string; hint: string }

export type AccessRequestListProps<Access extends string> = {
  requests: AccessRequestRow[]
  /** Who is being decided on, whose buttons wait. */
  deciding?: string
  /** Lets them in, with what was chosen where there are `choices`. Left out for whoever may not let anyone in. */
  onApprove?: (id: string, access?: Access) => void
  /** Turns them down. Left out, as `onApprove`, for whoever may not let anyone in. */
  onDeny?: (id: string) => void
  /** What Approve offers, in a menu, where there is more than one thing to give. */
  choices?: ApproveChoice<Access>[]
  onTint?: boolean
}

/**
 * Whoever asked for access, first asked first: each with their account, when, what they hold
 * already, what they wrote, and, for whoever may let people in, Approve and Deny. Nothing where nobody asked.
 */
export const AccessRequestList = <Access extends string>({ requests, deciding, onApprove, onDeny, choices, onTint }: AccessRequestListProps<Access>) => {
  if (requests.length === 0) return null
  return (
    <ListGroup label="Requests" onTint={onTint}>
      {requests.map(({ id, name, message, requested, holds }) => {
        const when = formatActivity(requested)
        const busy = deciding !== undefined
        return (
          <div key={id} className="flex flex-col">
            <MemberListItem
              name={name}
              role={when}
              detail={[id, holds, onApprove && when].filter(Boolean).join(' · ')}
              access={onApprove && onDeny && (
                <span className="flex shrink-0 items-center gap-1">
                  {deciding === id ? <span role="status" className="px-3 text-kumo-subtle">Deciding…</span> : (
                    <>
                      <Button variant="ghost" disabled={busy} onClick={() => onDeny(id)}>Deny</Button>
                      {choices && choices.length > 1 ? (
                        // Its menu has no disabled state: `onApprove` refuses while another is decided.
                        <DropdownMenu label="Approve" triggerVariant="primary" caret align="end">
                          {choices.map(({ value, label, hint }) => (
                            <DropdownMenu.Item key={value} description={hint} onSelect={() => onApprove(id, value)}>{label}</DropdownMenu.Item>
                          ))}
                        </DropdownMenu>
                      ) : (
                        <Button variant="primary" disabled={busy} onClick={() => onApprove(id, choices?.[0]?.value)}>Approve</Button>
                      )}
                    </>
                  )}
                </span>
              )}
            />
            {message && (
              <p className="ms-13 me-3 mb-2 border-s-2 border-kumo-line ps-3 text-sm text-pretty whitespace-pre-wrap text-kumo-default">{message}</p>
            )}
          </div>
        )
      })}
    </ListGroup>
  )
}
