import type { AdminUsageGadget, AdminUsageGadgetDetail, AdminUsageSharing, NamedUser } from '@gadgets/workshop-shared/api'
import { DailyChart } from '@/components/DailyChart'
import { formatCompactCount, formatCount, formatDay, formatDayWithYear, formatLastDay, formatLongDay, formatMoney, noCallsSaid, utcDay, USAGE_SO_FAR } from './usageFigures'
import { DialogHeader, Figures, Loading, Part, Quiet, VendorRow } from './UsageDialog'
import { Dash, UsageHint } from './UsageHint'
import { ReadFailed } from './UsageList'
import { SOURCE_TONES } from './usagePalette'
import { useShowUsage, type UsageItem } from './usageShow'
import { useServices, vendorFace } from './useServices'
import { useUsageRead } from './useUsageRead'

/** Who can reach a gadget, as Insights says it. */
export const SHARING_NAMES: Record<AdminUsageSharing, string> = { private: 'Private', shared: 'Shared', link: 'Link' }

/** What each sharing means, for pointing at it. */
export const SHARING_DETAILS: Record<AdminUsageSharing, string> = {
  private: 'Only its owner can reach it',
  shared: 'Collaborators its owner added can reach it',
  link: 'Anyone with a share link to it can reach it',
}

/** Where a gadget lives, said as a workspace: "in Platform team workspace". */
export const workspaceLine = ({ workspaceTitle }: { workspaceTitle?: string }) => (workspaceTitle ? `in ${workspaceTitle}` : undefined)

/**
 * Who made a gadget, where it is someone besides its owner, as a byline says it: "made by Ana". Where
 * the makers are what a list is of (`credit`), said of every gadget, its owner's too, and of one
 * whose maker is not known.
 */
export const madeBy = ({ maker, owner }: { maker?: NamedUser; owner?: NamedUser }, credit = false) =>
  maker ? (credit || maker.id !== owner?.id ? `made by ${maker.name}` : undefined) : credit ? 'maker not recorded' : undefined

/** How "People" and "Others using" differ, as every view says it. */
export const GADGET_PEOPLE_HINTS = {
  users: 'Everyone who opened it, its owner too',
  usersBesidesOwner: 'People who opened it besides its owner',
} as const

const plural = (count: number, one: string, many: string) => `${formatCount(count)} ${count === 1 ? one : many}`

// Its figures over the window: how many besides its owner used it, how often it was opened and ran,
// large; who can reach it, everyone who used it, when it was made and last used, and its
// workspace's spend, quieter.
const GadgetFigures = ({ gadget }: { gadget: AdminUsageGadget }) => {
  const today = utcDay(Date.now())
  const day = (value: string | undefined, why: string) => (value ? <span title={formatDayWithYear(value)}>{formatLastDay(value, today)}</span> : <Dash why={why} />)
  return (
    <Figures
      lead={[
        [<UsageHint key="others" hint={GADGET_PEOPLE_HINTS.usersBesidesOwner}>Others using</UsageHint>, formatCount(gadget.usersBesidesOwner)],
        [<UsageHint key="opens" hint="Counted once per person a day">Opens</UsageHint>, formatCount(gadget.opens)],
        [<UsageHint key="runs" hint="Times a schedule, event or callback woke it">Runs</UsageHint>, formatCount(gadget.runs)],
      ]}
      rest={[
        ['Sharing', <UsageHint key="sharing" hint={SHARING_DETAILS[gadget.sharing]}>{SHARING_NAMES[gadget.sharing]}{gadget.collaborators > 0 && ` · ${plural(gadget.collaborators, 'collaborator', 'collaborators')}`}</UsageHint>],
        [<UsageHint key="people" hint={GADGET_PEOPLE_HINTS.users}>Everyone using</UsageHint>, formatCount(gadget.users)],
        ['Made', day(gadget.created, 'Made before usage was recorded')],
        ['Last used', day(gadget.lastUsed, 'Not opened since usage was recorded')],
        [<UsageHint key="spend" hint="Spend in its workspace, shared by every gadget there">Workspace spend</UsageHint>, formatMoney(gadget.workspaceSpend)],
      ]}
    />
  )
}

// What the read of it says: opens and runs by day, and the gatekeepers its own code, UI or hooks called.
const Detail = ({ detail }: { detail: AdminUsageGadgetDetail }) => {
  const services = useServices()
  const show = useShowUsage()
  const called = detail.gadget.services
  return (
    <>
      <Part title="Opens and runs by day">
        <DailyChart
          aria-label="Its opens and runs by day"
          kind="line"
          days={detail.byDay.map(({ day }) => formatDay(day))}
          dayNames={detail.byDay.map(({ day }) => formatLongDay(day))}
          series={[
            { label: 'Opens', values: detail.byDay.map(({ opens }) => opens), tone: SOURCE_TONES.gadget },
            { label: 'Runs', values: detail.byDay.map(({ runs }) => runs), tone: SOURCE_TONES.automation },
          ]}
          formatValue={formatCount}
          formatTick={formatCompactCount}
          integer
          partialLast={USAGE_SO_FAR}
          height={140}
        />
      </Part>
      <Part title="Gatekeepers it called" count={Math.max(detail.connections.length, called.length)}>
        {detail.connections.length > 0
          ? (
              <ul className="flex flex-col">
                {detail.connections.map((vendor) => (
                  <VendorRow
                    key={vendor.vendorId}
                    face={vendorFace(services, vendor)}
                    end={`${plural(vendor.reads, 'read', 'reads')} · ${plural(vendor.actions, 'action', 'actions')}`}
                    onPress={() => show({ kind: 'gatekeeper', vendorId: vendor.vendorId, name: vendor.name })}
                  />
                ))}
              </ul>
            )
          : called.length > 0
            ? (
                // Which it called is known from before each gadget's own calls were counted.
                <>
                  <ul className="flex flex-col">
                    {called.map((vendor) => (
                      <VendorRow key={vendor.vendorId} face={vendorFace(services, vendor)} onPress={() => show({ kind: 'gatekeeper', vendorId: vendor.vendorId, name: vendor.name })} />
                    ))}
                  </ul>
                  <Quiet>{detail.gadgetCallsSince ? `Its reads and actions are counted from ${formatDay(detail.gadgetCallsSince)}.` : 'Its reads and actions are not counted yet.'}</Quiet>
                </>
              )
            : <Quiet>{noCallsSaid(detail.gadgetCallsSince, detail.from, detail.to)}.</Quiet>}
      </Part>
    </>
  )
}

export type GadgetDialogProps = {
  item: Extract<UsageItem, { kind: 'gadget' }>
  days: number
  onBack?: () => void
  onClose: () => void
}

/**
 * One gadget's use in the last `days` days: who owns it, who is shown on choosing them, and
 * where; its figures; its opens and runs by day; and the gatekeepers it called, with their reads
 * and actions, each shown on choosing it. Its figures come with the read where the list it was
 * chosen from did not have them.
 */
export const GadgetDialog = ({ item, days, onBack, onClose }: GadgetDialogProps) => {
  const show = useShowUsage()
  const { value: detail, failed, reload } = useUsageRead(JSON.stringify(['gadget', item.ref, days]), (admin) => admin.getUsageGadget(item.ref, { days }))
  const gadget = detail?.gadget ?? item.row
  const owner = gadget?.owner ?? item.owner
  return (
    <>
      <DialogHeader
        title={<span className="truncate">{item.title || 'Untitled'}</span>}
        parts={[
          `Last ${days} days`,
          owner
            ? <button type="button" onClick={() => show({ kind: 'person', person: owner })} className="cursor-pointer rounded-sm underline decoration-current/40 underline-offset-4 hover:text-kumo-default">{owner.name}</button>
            : 'Owner unknown',
          gadget && madeBy(gadget) && (
            <button type="button" onClick={() => gadget.maker && show({ kind: 'person', person: gadget.maker })} className="cursor-pointer rounded-sm underline decoration-current/40 underline-offset-4 hover:text-kumo-default">
              {madeBy(gadget)}
            </button>
          ),
          workspaceLine(gadget ?? item),
        ].filter(Boolean)}
        onBack={onBack}
        onClose={onClose}
      />
      <div className="flex min-h-0 flex-1 flex-col gap-6 overflow-y-auto px-6 pb-6">
        {gadget && <GadgetFigures gadget={gadget} />}
        {failed !== undefined
          ? <ReadFailed what="its activity" onRetry={reload} />
          : detail === undefined ? <Loading /> : <Detail detail={detail} />}
      </div>
    </>
  )
}
