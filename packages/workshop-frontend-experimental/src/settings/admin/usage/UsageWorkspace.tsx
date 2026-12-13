import type { AdminUsageWorkspace, AdminUsageWorkspaceDetail } from '@gadgets/workshop-shared/api'
import { DailyChart } from '@/components/DailyChart'
import { formatAxisMoney, formatCompactCount, formatCount, formatDay, formatDayWithYear, formatLastDay, formatLongDay, formatMoney, utcDay, USAGE_SO_FAR } from './usageFigures'
import { DialogHeader, Figures, Loading, NameTag, Part, Quiet, Row, useShowNext } from './UsageDialog'
import { Dash, UsageHint } from './UsageHint'
import { ChangeNote } from './UsageSummary'
import { ReadFailed } from './UsageList'
import { MONEY_TONE, SOURCE_TONES } from './usagePalette'
import type { UsageItem } from './usageShow'
import { useUsageRead } from './useUsageRead'
import { SHARING_DETAILS, SHARING_NAMES, WORKSPACE_HINTS } from './usageWords'

// Its figures over the window: spend, with how it moved, turns, members and gadgets, large; who can
// reach it, how many gadgets are new, when it was last active and created, quieter.
const WorkspaceFigures = ({ workspace, days, compare }: { workspace: AdminUsageWorkspace; days: number; compare: boolean }) => {
  const today = utcDay(Date.now())
  const day = (value: string | undefined, none: string | ReturnType<typeof Dash>) => (value ? <span title={formatDayWithYear(value)}>{formatLastDay(value, today)}</span> : none)
  return (
    <Figures
      lead={[
        [<UsageHint key="spend" hint={WORKSPACE_HINTS.spend}>Spend</UsageHint>, formatMoney(workspace.spend.value), compare && <ChangeNote count={workspace.spend} days={days} format={formatMoney} />],
        [<UsageHint key="turns" hint={WORKSPACE_HINTS.turns}>Turns</UsageHint>, formatCount(workspace.turns)],
        [<UsageHint key="members" hint={WORKSPACE_HINTS.members}>Members</UsageHint>, formatCount(workspace.members)],
        [<UsageHint key="gadgets" hint="Gadgets in it now">Gadgets</UsageHint>, formatCount(workspace.gadgets)],
      ]}
      rest={[
        ['Sharing', <UsageHint key="sharing" hint={SHARING_DETAILS[workspace.sharing]}>{SHARING_NAMES[workspace.sharing]}</UsageHint>],
        ['New gadgets', formatCount(workspace.gadgetsNew)],
        ['Last active', day(workspace.lastActive, 'Never')],
        ['Created', day(workspace.created, <Dash why="Created before usage was recorded" />)],
      ]}
    />
  )
}

// What the read of it says: spend and turns by day, its members and its gadgets, each shown on choosing it.
const Detail = ({ detail }: { detail: AdminUsageWorkspaceDetail }) => {
  const show = useShowNext()
  const { workspace, byDay, members, gadgets } = detail
  const days = byDay.map(({ day }) => formatDay(day))
  const dayNames = byDay.map(({ day }) => formatLongDay(day))
  return (
    <>
      <Part title="Spend by day">
        <DailyChart
          aria-label="Its spend by day"
          kind="bar"
          days={days}
          dayNames={dayNames}
          series={[{ label: 'Spend', values: byDay.map(({ spend }) => spend), tone: MONEY_TONE }]}
          formatValue={formatMoney}
          formatTick={formatAxisMoney}
          partialLast={USAGE_SO_FAR}
          height={120}
        />
      </Part>
      <Part title="Turns by day">
        <DailyChart
          aria-label="Its chat turns by day"
          kind="line"
          days={days}
          dayNames={dayNames}
          series={[{ label: 'Turns', values: byDay.map(({ turns }) => turns), tone: SOURCE_TONES.chat }]}
          formatValue={formatCount}
          formatTick={formatCompactCount}
          integer
          partialLast={USAGE_SO_FAR}
          height={120}
        />
      </Part>
      <Part title="Members" count={members.length}>
        {members.length === 0
          ? <Quiet>No one has access to it.</Quiet>
          : (
              <ul className="flex flex-col">
                {members.map((person) => (
                  <Row
                    key={person.id}
                    start={<span className="flex items-center gap-2"><span className="truncate">{person.name}</span>{person.id === workspace.owner?.id && <NameTag>Owner</NameTag>}</span>}
                    onPress={() => show({ kind: 'person', person })}
                  />
                ))}
              </ul>
            )}
      </Part>
      <Part title="Gadgets" count={gadgets.length}>
        {gadgets.length === 0
          ? <Quiet>No gadgets in it.</Quiet>
          : (
              <ul className="flex flex-col">
                {gadgets.map((gadget) => (
                  <Row
                    key={gadget.ref}
                    start={gadget.title || 'Untitled'}
                    onPress={() => show({ kind: 'gadget', ref: gadget.ref, title: gadget.title, workspaceTitle: workspace.title, workspaceRef: workspace.ref, owner: workspace.owner })}
                  />
                ))}
              </ul>
            )}
      </Part>
    </>
  )
}

export type WorkspaceDialogProps = {
  item: Extract<UsageItem, { kind: 'workspace' }>
  days: number
  compare: boolean
  onBack?: () => void
  onClose: () => void
}

/**
 * One workspace's use in the last `days` days: who owns it, who is shown on choosing them; its
 * figures; its spend and turns by day; and its members and gadgets, each shown on choosing it. Its
 * figures come with the read where the list it was chosen from did not have them.
 */
export const WorkspaceDialog = ({ item, days, compare, onBack, onClose }: WorkspaceDialogProps) => {
  const show = useShowNext()
  const { value: detail, failed, reload } = useUsageRead(JSON.stringify(['workspace', item.ref, days]), (admin) => admin.getUsageWorkspace(item.ref, { days }))
  const workspace = detail?.workspace ?? item.row
  const owner = workspace?.owner ?? item.owner
  return (
    <>
      <DialogHeader
        title={<span className="truncate">{workspace?.title || item.title || 'Untitled'}</span>}
        parts={[
          `Last ${days} days`,
          owner
            ? <button type="button" onClick={() => show({ kind: 'person', person: owner })} className="cursor-pointer rounded-sm underline decoration-current/40 underline-offset-4 hover:text-kumo-default">{owner.name}</button>
            : 'Owner unknown',
        ]}
        onBack={onBack}
        onClose={onClose}
      />
      <div className="flex min-h-0 flex-1 flex-col gap-6 overflow-y-auto px-6 pb-6">
        {workspace && <WorkspaceFigures workspace={workspace} days={days} compare={compare} />}
        {failed !== undefined
          ? <ReadFailed what="its activity" onRetry={reload} />
          : detail === undefined ? <Loading /> : <Detail detail={detail} />}
      </div>
    </>
  )
}
