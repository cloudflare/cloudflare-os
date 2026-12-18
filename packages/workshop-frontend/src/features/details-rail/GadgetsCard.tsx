import { ArrowCircleUp, Code, Lightning } from '@phosphor-icons/react'
import type { RpcStub } from 'capnweb'
import type { GadgetSummary, PublicApi, WorkpieceId } from '@gadgets/workshop-shared/api'
import { FormatGlyph } from '../../components/format/FormatVisuals'
import { GadgetContextMenu } from '../gadget-deletion/GadgetContextMenu'
import RailCard from './RailCard'
import RailRow, { RailDot, RailRowAction } from './RailRow'
import { useBlueprintUpdates } from './useBlueprintUpdates'

/**
 * The project's gadgets as the chat sees them: the kept ones and this chat's drafts. Each row
 * opens the gadget's UI in the pane (its hover action, the code) and shows its head commit, a
 * draft mark, a mark when its blueprint has a newer release, and how many of its actions wait on
 * the user; right-click offers Delete.
 */
const GadgetsCard = ({
  publicApi, gadgets, currentId, agentEditingId, hookedGadgetIds, waitingByGadget, onOpen, onOpenCode, onDelete,
}: {
  publicApi: RpcStub<PublicApi>
  gadgets: readonly GadgetSummary[]
  /** The workpiece the pane shows, if any. */
  currentId: WorkpieceId | null
  /** The workpiece the agent is writing to. */
  agentEditingId: WorkpieceId | null
  /** Gadgets with an enabled hook, whose code an outside event can wake. */
  hookedGadgetIds: ReadonlySet<WorkpieceId>
  /** Actions waiting on the user, by the gadget that asked. */
  waitingByGadget: ReadonlyMap<WorkpieceId, number>
  onOpen: (id: WorkpieceId) => void
  onOpenCode: (id: WorkpieceId) => void
  onDelete: (gadget: GadgetSummary) => void
}) => {
  const updatable = useBlueprintUpdates(publicApi, gadgets)
  if (gadgets.length === 0) return null
  return (
    <RailCard id="gadgets" label="Gadgets" count={gadgets.length}>
      {gadgets.map(gadget => {
        const waiting = waitingByGadget.get(gadget.id) ?? 0
        return (
          <GadgetContextMenu
            key={gadget.id}
            onDelete={() => onDelete(gadget)}
            trigger={(
              <RailRow
                title={gadget.title}
                tooltip={[
                  gadget.title,
                  gadget.commitId && `Head ${gadget.commitId.slice(0, 7)}`,
                  gadget.chatId !== undefined && 'Draft in this chat',
                  updatable.has(gadget.id) && 'Its blueprint has a newer release',
                  waiting > 0 && `${waiting} ${waiting === 1 ? 'action waits' : 'actions wait'} on you`,
                ].filter(Boolean).join('\n')}
                current={gadget.id === currentId}
                onClick={() => onOpen(gadget.id)}
                leading={<FormatGlyph output={gadget.output} size="sm" />}
                marks={(
                  <>
                    {gadget.chatId !== undefined && <span className="shrink-0 text-[11px] text-kumo-inactive">draft</span>}
                    {agentEditingId === gadget.id && (
                      <span role="img" aria-label="Agent editing" className="size-1.5 shrink-0 animate-pulse rounded-full bg-kumo-brand" />
                    )}
                    {hookedGadgetIds.has(gadget.id) && (
                      <Lightning role="img" aria-label="Hooks enabled" size={12} weight="fill" className="shrink-0 text-kumo-inactive" />
                    )}
                    {updatable.has(gadget.id) && (
                      <ArrowCircleUp role="img" aria-label="Blueprint update available" size={12} className="shrink-0 text-kumo-subtle" />
                    )}
                    {waiting > 0 && (
                      <span className="flex shrink-0 items-center gap-1 text-[11px] tabular-nums text-kumo-subtle">
                        <RailDot tone="warning" label={`${waiting} waiting`} />
                        {waiting}
                      </span>
                    )}
                  </>
                )}
                trailing={gadget.commitId?.slice(0, 7)}
                hoverAction={(
                  <RailRowAction label={`Open the code of ${gadget.title}`} onClick={() => onOpenCode(gadget.id)}>
                    <Code size={13} />
                  </RailRowAction>
                )}
              />
            )}
          />
        )
      })}
    </RailCard>
  )
}

export default GadgetsCard
