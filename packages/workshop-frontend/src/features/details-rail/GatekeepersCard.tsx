import { Fragment } from 'react'
import type { RpcStub } from 'capnweb'
import type { AuthenticatedApi, GadgetSummary, Overseer, WorkpieceId } from '@gadgets/workshop-shared/api'
import { GatekeeperIcon } from '../../components/GatekeeperIcon'
import { useVendorBranding } from '../../useVendorBranding'
import RailCard from './RailCard'
import RailRow from './RailRow'
import { gatekeeperKindLabel, type RailGatekeeper } from './gatekeeperUnion'
import { useGatekeepers } from './useGatekeepers'

const KIND_LONG: Record<string, string> = {
  gatekeeper: 'Vendor resource',
  aiModel: 'Model',
  ambient: 'Ambient, given to every gadget',
  admin: 'Deployment admin',
}

const tooltipOf = (gatekeeper: RailGatekeeper) => [
  `${gatekeeper.title} · ${gatekeeper.kind ? KIND_LONG[gatekeeper.kind] ?? gatekeeper.kind : 'Gone'}` +
    (gatekeeper.vendorId ? ` (${gatekeeper.vendorId})` : ''),
  ...gatekeeper.bindings.map(binding =>
    `${binding.name} in ${binding.gadgetTitle}${binding.pending ? ' (proposed in this chat)' : ''}`),
].join('\n')

/**
 * The gatekeepers the visible gadgets bind: vendor, resource title and kind, then the name each
 * gadget binds it under. A row opens the gatekeeper's own UI in the pane. One that no visible
 * gadget binds is not known here (see the plan's "What the spike works around").
 */
const GatekeepersCard = ({ overseer, authenticatedApi, gadgets, chatId, isWorkpiece, version, currentId, onOpen }: {
  overseer: RpcStub<Overseer>
  authenticatedApi: RpcStub<AuthenticatedApi>
  gadgets: readonly GadgetSummary[]
  /** The working chat, whose proposed bindings are listed too. */
  chatId: number | null
  isWorkpiece: (id: WorkpieceId) => boolean
  /** Changes whenever a binding may have. */
  version: string
  /** The gatekeeper the pane shows, if any. */
  currentId: WorkpieceId | null
  onOpen: (gatekeeper: RailGatekeeper) => void
}) => {
  const gatekeepers = useGatekeepers({ overseer, gadgets, chatId, isWorkpiece, version })
  const branding = useVendorBranding(authenticatedApi)
  if (!gatekeepers || gatekeepers.length === 0) return null
  return (
    <RailCard id="gatekeepers" label="Gatekeepers" count={gatekeepers.length}>
      {gatekeepers.map(gatekeeper => {
        const brand = gatekeeper.vendorId ? branding.get(gatekeeper.vendorId) : undefined
        return (
          <RailRow
            key={gatekeeper.id}
            title={gatekeeper.title}
            tooltip={tooltipOf(gatekeeper)}
            current={gatekeeper.id === currentId}
            onClick={() => onOpen(gatekeeper)}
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
        )
      })}
    </RailCard>
  )
}

export default GatekeepersCard
