import { Fragment } from 'react'
import { FileText } from '@phosphor-icons/react'
import type { RpcStub } from 'capnweb'
import type { AuthenticatedApi, GadgetSummary, Overseer, WorkpieceId } from '@gadgets/workshop-shared/api'
import { GatekeeperIcon } from '../../components/GatekeeperIcon'
import { useVendorBranding } from '../../useVendorBranding'
import { previewKey, type ConnectionPreview } from '../connection-preview/connectionPreview'
import RailCard from './RailCard'
import RailRow, { RailDot } from './RailRow'
import { gatekeeperGroups, gatekeeperKindLabel, type GatekeeperGroup, type RailGatekeeper } from './gatekeeperUnion'
import { useGatekeepers } from './useGatekeepers'

const KIND_LONG: Record<string, string> = {
  gatekeeper: 'Vendor resource',
  aiModel: 'Model',
  ambient: 'Ambient, given to every gadget',
  admin: 'Deployment admin',
}

const WAITING = 'Changes waiting'

const tooltipOf = (gatekeeper: RailGatekeeper, waiting: boolean) => [
  `${gatekeeper.title} · ${gatekeeper.kind ? KIND_LONG[gatekeeper.kind] ?? gatekeeper.kind : 'Gone'}` +
    (gatekeeper.vendorId ? ` (${gatekeeper.vendorId})` : ''),
  ...gatekeeper.bindings.map(binding =>
    `${binding.name} in ${binding.gadgetTitle}${binding.pending ? ' (proposed in this chat)' : ''}`),
  waiting && WAITING,
].filter(Boolean).join('\n')

/**
 * The gatekeepers the visible gadgets bind: vendor, resource title and kind, then the name each
 * gadget binds it under. A row opens the gatekeeper's own UI in the pane. One that no visible
 * gadget binds is not known here (see the plan's "What the spike works around"), unless changes to
 * it wait.
 *
 * Changes waiting in the chat (`waiting`) mark the gatekeeper they are to, whose row opens the
 * view of it they show in; a change to one item of a gatekeeper adds a row for that item under it.
 * Those rows stay shown while the card is collapsed.
 */
const GatekeepersCard = ({
  overseer, authenticatedApi, gadgets, chatId, isWorkpiece, version, waiting, currentView, onOpen, onOpenView,
}: {
  overseer: RpcStub<Overseer>
  authenticatedApi: RpcStub<AuthenticatedApi>
  gadgets: readonly GadgetSummary[]
  /** The working chat, whose proposed bindings are listed too. */
  chatId: number | null
  isWorkpiece: (id: WorkpieceId) => boolean
  /** Changes whenever a binding may have. */
  version: string
  /** The views of gatekeepers that changes wait on in the chat, oldest change first. */
  waiting: readonly ConnectionPreview[]
  /** The view the pane shows, by its `previewKey`, if any. */
  currentView: string | null
  onOpen: (gatekeeper: RailGatekeeper) => void
  onOpenView: (view: ConnectionPreview) => void
}) => {
  const gatekeepers = useGatekeepers({ overseer, gadgets, chatId, isWorkpiece, version })
  const branding = useVendorBranding(authenticatedApi)
  const groups = gatekeeperGroups(gatekeepers ?? [], waiting)
  if (groups.length === 0) return null

  const itemRow = (view: ConnectionPreview, nested: boolean) => (
    <div key={previewKey(view)} className={nested ? 'pl-5' : undefined}>
      <RailRow
        title={view.title}
        tooltip={[view.title, view.connectionTitle, WAITING].filter(Boolean).join('\n')}
        current={currentView === previewKey(view)}
        onClick={() => onOpenView(view)}
        leading={<FileText size={13} />}
        marks={<RailDot tone="warning" label={WAITING} />}
        trailing={!nested && view.connectionTitle !== undefined
          ? <span className="font-sans">{view.connectionTitle}</span>
          : undefined}
      />
    </div>
  )

  const groupRows = ({ gatekeeperId, gatekeeper, view, items }: GatekeeperGroup) => {
    const current = currentView === previewKey({ gatekeeperId })
    const marks = view && <RailDot tone="warning" label={WAITING} />
    if (!gatekeeper) {
      return (
        <Fragment key={gatekeeperId}>
          {view && (
            <RailRow
              title={view.title}
              tooltip={`${view.title}\n${WAITING}`}
              current={current}
              onClick={() => onOpenView(view)}
              leading={view.iconUrl
                ? <img src={view.iconUrl} alt="" className="size-4" />
                : <GatekeeperIcon fallbackText={view.title} size={10} className="size-4 rounded-[4px]" />}
              marks={marks}
            />
          )}
          {items.map(item => itemRow(item, view !== undefined))}
        </Fragment>
      )
    }
    const brand = gatekeeper.vendorId ? branding.get(gatekeeper.vendorId) : undefined
    return (
      <Fragment key={gatekeeperId}>
        <RailRow
          title={gatekeeper.title}
          tooltip={tooltipOf(gatekeeper, view !== undefined)}
          current={current}
          onClick={() => view ? onOpenView(view) : onOpen(gatekeeper)}
          leading={(
            <GatekeeperIcon
              vendorId={gatekeeper.vendorId}
              fallbackText={gatekeeper.title}
              logoUrl={brand?.logoUrl}
              color={brand?.color}
              size={10}
              className="size-4 rounded-[4px]"
            />
          )}
          marks={marks}
          trailing={gatekeeperKindLabel(gatekeeper)}
          detail={gatekeeper.bindings.map((binding, index) => (
            <Fragment key={`${binding.gadgetId}:${binding.name}`}>
              {index > 0 && ' · '}
              <span className="font-mono text-kumo-subtle">{binding.name}</span>
              {` in ${binding.gadgetTitle}`}
              {binding.pending && <span className="italic"> proposed</span>}
            </Fragment>
          ))}
        />
        {items.map(item => itemRow(item, true))}
      </Fragment>
    )
  }

  const waitingGroups = groups.filter(group => group.view || group.items.length > 0)
  return (
    <RailCard
      id="gatekeepers"
      label="Gatekeepers"
      count={groups.length}
      collapsedChildren={waitingGroups.length > 0 ? waitingGroups.map(groupRows) : undefined}
    >
      {groups.map(groupRows)}
    </RailCard>
  )
}

export default GatekeepersCard
