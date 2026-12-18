import { Lightning } from '@phosphor-icons/react'
import type { GadgetSummary, WorkpieceId } from '@gadgets/workshop-shared/api'
import { FormatGlyph } from '../../components/format/FormatVisuals'
import { GadgetContextMenu } from '../gadget-deletion/GadgetContextMenu'
import RailCard from './RailCard'
import RailRow from './RailRow'

/**
 * The project's gadgets as the chat sees them: the kept ones and this chat's drafts. Each row
 * opens the gadget's UI in the pane and shows its head commit; right-click offers Delete.
 */
const GadgetsCard = ({ gadgets, currentId, agentEditingId, hookedGadgetIds, onOpen, onDelete }: {
  gadgets: readonly GadgetSummary[]
  /** The workpiece the pane shows, if any. */
  currentId: WorkpieceId | null
  /** The workpiece the agent is writing to. */
  agentEditingId: WorkpieceId | null
  /** Gadgets with an enabled hook, whose code an outside event can wake. */
  hookedGadgetIds: ReadonlySet<WorkpieceId>
  onOpen: (id: WorkpieceId) => void
  onDelete: (gadget: GadgetSummary) => void
}) => {
  if (gadgets.length === 0) return null
  return (
    <RailCard id="gadgets" label="Gadgets" count={gadgets.length}>
      {gadgets.map(gadget => (
        <GadgetContextMenu
          key={gadget.id}
          onDelete={() => onDelete(gadget)}
          trigger={(
            <RailRow
              title={gadget.title}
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
                </>
              )}
              trailing={gadget.commitId?.slice(0, 7)}
            />
          )}
        />
      ))}
    </RailCard>
  )
}

export default GadgetsCard
