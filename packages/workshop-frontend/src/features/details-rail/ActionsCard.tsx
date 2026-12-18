import { ClockCounterClockwise, ListChecks, Stack, ShieldCheck } from '@phosphor-icons/react'
import type { ActionLogEntry, WorkpieceId } from '@gadgets/workshop-shared/api'
import type { ActivityView } from '../../Activity'
import RailCard from './RailCard'
import RailRow, { RailDot } from './RailRow'

// More than this many waiting actions fold into one row, which opens them all.
const MAX_WAITING_ROWS = 5

/**
 * The project's actions: each one waiting on the user, the staged ones (actions with no chat that
 * wait to be applied), and the log and the auto-approval rules. Each row opens the action log in
 * the pane on the matching view. Always drawn, since the log is reachable from nowhere else.
 */
const ActionsCard = ({ waiting, staged, currentView, gadgetTitleOf, onOpen }: {
  /** Actions waiting on the user, oldest first. */
  waiting: readonly ActionLogEntry[]
  /** Actions with no chat waiting to be applied (WorkspaceMetadata.stagedActions). */
  staged: number
  /** The log's view the pane shows, if it shows the log. */
  currentView: ActivityView | null
  gadgetTitleOf: (id: WorkpieceId) => string | undefined
  onOpen: (view: ActivityView) => void
}) => {
  const shown = waiting.length > MAX_WAITING_ROWS ? waiting.slice(0, MAX_WAITING_ROWS - 1) : waiting
  const folded = waiting.length - shown.length
  return (
    <RailCard id="actions" label="Actions" count={waiting.length}>
      {shown.map(entry => {
        const asker = entry.gadgetId !== undefined ? gadgetTitleOf(entry.gadgetId) : undefined
        return (
          <RailRow
            key={entry.id}
            title={entry.description.title}
            tooltip={[entry.description.title, entry.resourceTitle, asker && `Asked by ${asker}`]
              .filter(Boolean).join('\n')}
            onClick={() => onOpen('review')}
            leading={<RailDot tone="warning" />}
            trailing={<span className="font-sans">{asker ?? entry.resourceTitle}</span>}
          />
        )
      })}
      {folded > 0 && (
        <RailRow
          title={`${folded} more waiting`}
          onClick={() => onOpen('review')}
          leading={<RailDot tone="warning" />}
        />
      )}
      {staged > 0 && (
        <RailRow
          title="Staged"
          tooltip="Actions with no chat (from gadgets, hooks and runs) waiting to be applied"
          onClick={() => onOpen('review')}
          leading={<Stack size={13} />}
          trailing={staged}
        />
      )}
      {waiting.length === 0 && staged === 0 && (
        <RailRow
          title="Nothing waiting"
          current={currentView === 'review'}
          onClick={() => onOpen('review')}
          leading={<ListChecks size={13} />}
        />
      )}
      <RailRow
        title="Log"
        current={currentView === 'history'}
        onClick={() => onOpen('history')}
        leading={<ClockCounterClockwise size={13} />}
      />
      <RailRow
        title="Auto-approval rules"
        current={currentView === 'auto'}
        onClick={() => onOpen('auto')}
        leading={<ShieldCheck size={13} />}
      />
    </RailCard>
  )
}

export default ActionsCard
