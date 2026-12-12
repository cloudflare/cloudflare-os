import type { AdminUsageGadget, AdminUsageSharing } from '@gadgets/workshop-shared/api'
import { Cancel01Icon } from '@/components/icons'
import { ServiceLogo } from '@/components/ServiceLogo'
import { Button, Dialog } from '@gadgets/ui'
import { formatCount, formatDayWithYear, formatLastDay, formatMoney, UNKNOWN, utcDay } from './usageFigures'
import { UsageHint } from './UsageHint'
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

export type UsageGadgetProps = {
  /** What is shown, or none, when it is closed. */
  gadget?: AdminUsageGadget
  days: number
  onClose: () => void
}

/**
 * One gadget's use in the last `days` days, over the list it was chosen from: who owns it and
 * where, who can reach it, when it was made and last used, who used it and how often, how often it
 * ran on its own, its workspace's spend, which every gadget there shares, and the gatekeepers it called.
 */
export const UsageGadget = ({ gadget, days, onClose }: UsageGadgetProps) => {
  const services = useServices()
  const today = utcDay(Date.now())
  const day = (value?: string) => (value ? formatLastDay(value, today) : UNKNOWN)
  return (
    <Dialog open={gadget !== undefined} onOpenChange={(open) => { if (!open) onClose() }}>
      {gadget && (
        <>
          <header className="flex items-start gap-3 p-6 pb-4">
            <div className="flex min-w-0 flex-1 flex-col gap-1 leading-snug">
              <Dialog.Title className="truncate text-lg font-medium text-kumo-default">{gadget.title || 'Untitled'}</Dialog.Title>
              <Dialog.Description className="text-sm text-kumo-subtle">
                {[gadget.owner?.name, workspaceLine(gadget)].filter(Boolean).join(' · ') || 'Owner unknown'}
              </Dialog.Description>
            </div>
            <Button variant="ghost" icon={<Cancel01Icon weight="bold" />} aria-label="Close" onClick={onClose} className="text-kumo-subtle hover:text-kumo-default focus-visible:text-kumo-default" />
          </header>
          <div className="flex min-h-0 flex-1 flex-col gap-6 overflow-y-auto px-6 pb-6">
            <dl className="grid grid-cols-2 gap-x-6 gap-y-3 sm:grid-cols-3">
              {([
                ['Sharing', <UsageHint key="sharing" hint={SHARING_DETAILS[gadget.sharing]}>{SHARING_NAMES[gadget.sharing]}{gadget.collaborators > 0 && ` · ${formatCount(gadget.collaborators)} ${gadget.collaborators === 1 ? 'collaborator' : 'collaborators'}`}</UsageHint>],
                ['Made', <span key="made" title={gadget.created && formatDayWithYear(gadget.created)}>{day(gadget.created)}</span>],
                ['Last used', <span key="used" title={gadget.lastUsed && formatDayWithYear(gadget.lastUsed)}>{day(gadget.lastUsed)}</span>],
                ['Others using', formatCount(gadget.usersBesidesOwner)],
                ['People', formatCount(gadget.users)],
                ['Opens', formatCount(gadget.opens)],
                ['Runs', formatCount(gadget.runs)],
                [<UsageHint key="spend" hint="Spend in its workspace, shared by every gadget there">Workspace spend</UsageHint>, formatMoney(gadget.workspaceSpend)],
              ] as const).map(([label, value], index) => (
                <div key={index} className="flex min-w-0 flex-col">
                  <dt className="text-sm text-kumo-subtle">{label}</dt>
                  <dd className="truncate text-kumo-default tabular-nums">{value}</dd>
                </div>
              ))}
            </dl>
            <p className="text-sm text-kumo-subtle">In the last {days} days.</p>
            <section aria-label="Gatekeepers it called" className="flex flex-col gap-2">
              <h3 className="text-sm font-medium text-kumo-default">Gatekeepers it called</h3>
              {gadget.services.length === 0
                ? <p className="text-sm text-kumo-subtle">None in this time.</p>
                : (
                    <ul className="flex flex-col">
                      {gadget.services.map((vendor) => {
                        const face = vendorFace(services, vendor)
                        return (
                          <li key={vendor.vendorId} className="flex items-center gap-3 border-t border-kumo-line py-2 first:border-t-0">
                            <ServiceLogo name={face.name} src={face.logoUrl} color={face.color} small />
                            <span className="min-w-0 truncate text-kumo-default">{face.name}</span>
                          </li>
                        )
                      })}
                    </ul>
                  )}
            </section>
          </div>
        </>
      )}
    </Dialog>
  )
}
