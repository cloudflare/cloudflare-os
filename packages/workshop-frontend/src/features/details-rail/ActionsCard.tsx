import { ListChecks } from '@phosphor-icons/react'
import RailCard from './RailCard'
import RailRow from './RailRow'

/**
 * The project's actions: for now one row opening the log in the pane, with what waits on the
 * user. Always drawn, since the log is reachable from nowhere else on the page.
 */
const ActionsCard = ({ pending, current, onOpenLog }: {
  /** Actions waiting on the user. */
  pending: number
  /** The pane shows the log. */
  current: boolean
  onOpenLog: () => void
}) => (
  <RailCard id="actions" label="Actions" count={pending}>
    <RailRow
      title={pending > 0 ? `${pending} waiting on you` : 'Action log'}
      current={current}
      onClick={onOpenLog}
      leading={<ListChecks size={13} />}
      marks={pending > 0 && <span aria-hidden="true" className="size-1.5 shrink-0 rounded-full bg-kumo-warning" />}
    />
  </RailCard>
)

export default ActionsCard
