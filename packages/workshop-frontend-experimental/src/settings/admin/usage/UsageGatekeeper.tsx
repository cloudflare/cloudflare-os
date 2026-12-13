import { ADMIN_USAGE_CONNECTION_SOURCES, type AdminUsageConnectionDetail } from '@gadgets/workshop-shared/api'
import { DailyChart } from '@/components/DailyChart'
import { ServiceLogo } from '@/components/ServiceLogo'
import { formatCompactCount, formatCount, formatDay, formatLongDay, formatShare, SOURCE_NAMES, USAGE_SO_FAR } from './usageFigures'
import { DialogHeader, Figures, Loading, Part, Quiet, Row, useShowNext } from './UsageDialog'
import { workspaceLine } from './usageWords'
import { UsageHint } from './UsageHint'
import { ChangeNote } from './UsageSummary'
import { ReadFailed } from './UsageList'
import { SOURCE_TONES } from './usagePalette'
import type { UsageItem } from './usageShow'
import { useServices, vendorFace } from './useServices'
import { useUsageRead } from './useUsageRead'

const plural = (count: number, one: string, many: string) => `${formatCount(count)} ${count === 1 ? one : many}`

// What the read of it says: its figures, its calls by day by source, and the people and gadgets
// whose calls they most were, each shown on choosing them.
// The share of a gadget's calls its hooks made, where they made any: "60% from automations".
const automated = (bySource: { source: string; calls: number }[], calls: number) => {
  const hooked = bySource.find(({ source }) => source === 'automation')?.calls ?? 0
  return hooked > 0 ? `${formatShare(hooked, calls)} from automations` : undefined
}

const Detail = ({ detail, compare }: { detail: AdminUsageConnectionDetail; compare: boolean }) => {
  const show = useShowNext()
  const { connection, topPeople, topGadgets, byDay } = detail
  const mostPerson = Math.max(0, ...topPeople.map(({ calls }) => calls))
  const mostGadget = Math.max(0, ...topGadgets.map(({ calls }) => calls))
  return (
    <>
      <Figures
        lead={[
          [<UsageHint key="calls" hint="Reads and actions a workspace made through it">Calls</UsageHint>, formatCount(connection.calls.value), compare && <ChangeNote count={connection.calls} days={detail.days} />],
          [<UsageHint key="actions" hint="Calls that did something in the service">Actions</UsageHint>, formatCount(connection.actions)],
          ['People', formatCount(connection.people)],
          ['Workspaces', formatCount(connection.workspaces)],
        ]}
        rest={[]}
      />
      <Part title="Calls by day">
        <DailyChart
          aria-label="Its calls by day, by source"
          kind="bar"
          days={byDay.map(({ day }) => formatDay(day))}
          dayNames={byDay.map(({ day }) => formatLongDay(day))}
          series={ADMIN_USAGE_CONNECTION_SOURCES.map((source) => ({
            label: SOURCE_NAMES[source],
            values: byDay.map(({ bySource }) => bySource.find((part) => part.source === source)?.calls ?? 0),
            tone: SOURCE_TONES[source],
          }))}
          formatValue={formatCount}
          formatTick={formatCompactCount}
          integer
          partialLast={USAGE_SO_FAR}
          height={150}
        />
      </Part>
      <div className="grid gap-6 *:min-w-0 sm:grid-cols-2">
        <Part title="Top people">
          {topPeople.length === 0
            ? <Quiet>No one in this time.</Quiet>
            : (
                <ul className="flex flex-col">
                  {topPeople.map(({ person, calls, actions }) => (
                    <Row
                      key={person.id}
                      start={person.name}
                      end={`${plural(calls, 'call', 'calls')} · ${plural(actions, 'action', 'actions')}`}
                      part={calls}
                      whole={mostPerson}
                      tone={SOURCE_TONES.chat}
                      onPress={() => show({ kind: 'person', person })}
                    />
                  ))}
                </ul>
              )}
        </Part>
        <Part title="Top gadgets">
          {topGadgets.length === 0
            ? <Quiet>None recorded yet.</Quiet>
            : (
                <ul className="flex flex-col">
                  {topGadgets.map((gadget) => (
                    <Row
                      key={gadget.ref}
                      start={gadget.title || 'Untitled'}
                      end={plural(gadget.calls, 'call', 'calls')}
                      // How much came from its hooks rather than from someone using it, said as well as
                      // drawn, first, where a long workspace name cannot cut it off.
                      sub={[automated(gadget.bySource, gadget.calls), gadget.owner?.name, workspaceLine(gadget)].filter(Boolean).join(' · ')}
                      part={gadget.calls}
                      whole={mostGadget}
                      segments={gadget.bySource.map(({ source, calls }) => ({ id: source, value: calls, tone: SOURCE_TONES[source] }))}
                      onPress={() => show({ kind: 'gadget', ref: gadget.ref, title: gadget.title, workspaceTitle: gadget.workspaceTitle, workspaceRef: gadget.workspaceRef, owner: gadget.owner })}
                    />
                  ))}
                </ul>
              )}
        </Part>
      </div>
    </>
  )
}

export type GatekeeperDialogProps = {
  item: Extract<UsageItem, { kind: 'gatekeeper' }>
  days: number
  /** The window before was recorded all through, so a change from it means something. */
  compare: boolean
  onBack?: () => void
  onClose: () => void
}

/**
 * One gatekeeper's calls in the last `days` days: how many, how many did something, for how many
 * people and workspaces; its calls by day by source; and the people and gadgets that called it most.
 */
export const GatekeeperDialog = ({ item, days, compare, onBack, onClose }: GatekeeperDialogProps) => {
  const services = useServices()
  const { value: detail, failed, reload } = useUsageRead(JSON.stringify(['gatekeeper', item.vendorId, days]), (admin) => admin.getUsageConnection(item.vendorId, { days }))
  const face = vendorFace(services, { vendorId: item.vendorId, name: detail?.connection.name ?? item.name })
  return (
    <>
      <DialogHeader
        title={(
          <>
            <ServiceLogo name={face.name} src={face.logoUrl} color={face.color} tiny />
            <span className="truncate">{face.name}</span>
          </>
        )}
        parts={[
          `Last ${days} days`,
          detail && `${plural(detail.connection.reads, 'read', 'reads')} · ${plural(detail.connection.actions, 'action', 'actions')}`,
        ].filter(Boolean)}
        onBack={onBack}
        onClose={onClose}
      />
      <div className="flex min-h-0 flex-1 flex-col gap-6 overflow-y-auto px-6 pb-6">
        {failed !== undefined
          ? <ReadFailed what="its calls" onRetry={reload} />
          : detail === undefined ? <Loading /> : <Detail detail={detail} compare={compare} />}
      </div>
    </>
  )
}
