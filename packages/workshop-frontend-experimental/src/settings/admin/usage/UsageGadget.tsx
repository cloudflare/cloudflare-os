import type { AdminUsageGadget, AdminUsageSharing, NamedUser } from '@gadgets/workshop-shared/api'
import { Dialog } from '@gadgets/ui'
import { formatCount, formatDayWithYear, formatLastDay, formatMoney, utcDay } from './usageFigures'
import { DialogHeader, Figures, Part, Quiet, VendorRow } from './UsageDialog'
import { Dash, UsageHint } from './UsageHint'
import { useServices, vendorFace } from './useServices'

/** Who can reach a gadget, as Insights says it. */
export const SHARING_NAMES: Record<AdminUsageSharing, string> = { private: 'Private', shared: 'Shared', link: 'Link' }

/** What each sharing means, for pointing at it. */
export const SHARING_DETAILS: Record<AdminUsageSharing, string> = {
  private: 'Only its owner can reach it',
  shared: 'Collaborators its owner added can reach it',
  link: 'Anyone with a share link to it can reach it',
}

/** Where a gadget lives, said as a workspace: "in Platform team workspace". */
export const workspaceLine = ({ workspaceTitle }: AdminUsageGadget) => (workspaceTitle ? `in ${workspaceTitle} workspace` : undefined)

/** How "People" and "Others using" differ, as every view says it. */
export const GADGET_PEOPLE_HINTS = {
  users: 'Everyone who opened it, its owner too',
  usersBesidesOwner: 'People who opened it besides its owner',
} as const

export type UsageGadgetProps = {
  /** What is shown, or none, when it is closed. */
  gadget?: AdminUsageGadget
  days: number
  onClose: () => void
  /** Its owner was chosen, to be shown in turn. */
  onOwner?: (owner: NamedUser) => void
}

/**
 * One gadget's use in the last `days` days, over the list it was chosen from: who owns it, who
 * may be shown in turn, and where; how many people besides them used it, how often it was opened
 * and how often it ran on its own, large; who can reach it, everyone who used it, when it was made
 * and last used and its workspace's spend, which every gadget there shares; and the gatekeepers it called.
 */
export const UsageGadget = ({ gadget, days, onClose, onOwner }: UsageGadgetProps) => {
  const services = useServices()
  const today = utcDay(Date.now())
  const day = (value: string | undefined, why: string) => (value ? <span title={formatDayWithYear(value)}>{formatLastDay(value, today)}</span> : <Dash why={why} />)
  const owner = gadget?.owner
  return (
    <Dialog open={gadget !== undefined} onOpenChange={(open) => { if (!open) onClose() }}>
      {gadget && (
        <>
          <DialogHeader
            title={<span className="truncate">{gadget.title || 'Untitled'}</span>}
            parts={[
              `Last ${days} days`,
              owner
                ? onOwner
                  ? <button type="button" onClick={() => onOwner(owner)} className="cursor-pointer rounded-sm underline decoration-current/40 underline-offset-4 hover:text-kumo-default">{owner.name}</button>
                  : owner.name
                : 'Owner unknown',
              workspaceLine(gadget),
            ].filter(Boolean)}
            onClose={onClose}
          />
          <div className="flex min-h-0 flex-1 flex-col gap-6 overflow-y-auto px-6 pb-6">
            <Figures
              lead={[
                [<UsageHint key="others" hint={GADGET_PEOPLE_HINTS.usersBesidesOwner}>Others using</UsageHint>, formatCount(gadget.usersBesidesOwner)],
                [<UsageHint key="opens" hint="Counted once per person a day">Opens</UsageHint>, formatCount(gadget.opens)],
                [<UsageHint key="runs" hint="Times a schedule, event or callback woke it">Runs</UsageHint>, formatCount(gadget.runs)],
              ]}
              rest={[
                ['Sharing', <UsageHint key="sharing" hint={SHARING_DETAILS[gadget.sharing]}>{SHARING_NAMES[gadget.sharing]}{gadget.collaborators > 0 && ` · ${formatCount(gadget.collaborators)} ${gadget.collaborators === 1 ? 'collaborator' : 'collaborators'}`}</UsageHint>],
                [<UsageHint key="people" hint={GADGET_PEOPLE_HINTS.users}>People</UsageHint>, formatCount(gadget.users)],
                ['Made', day(gadget.created, 'Made before usage was recorded')],
                ['Last used', day(gadget.lastUsed, 'Not opened since usage was recorded')],
                [<UsageHint key="spend" hint="Spend in its workspace, shared by every gadget there">Workspace spend</UsageHint>, formatMoney(gadget.workspaceSpend)],
              ]}
            />
            <Part title="Gatekeepers it called" count={gadget.services.length}>
              {gadget.services.length === 0
                ? <Quiet>None in this time.</Quiet>
                : (
                    <ul className="flex flex-col">
                      {gadget.services.map((vendor) => <VendorRow key={vendor.vendorId} face={vendorFace(services, vendor)} />)}
                    </ul>
                  )}
            </Part>
          </div>
        </>
      )}
    </Dialog>
  )
}
