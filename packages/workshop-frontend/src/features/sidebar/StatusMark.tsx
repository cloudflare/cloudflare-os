import { Loader } from '@cloudflare/kumo'
import type { ChatStatus } from './sidebarModel'

const LABELS: Record<ChatStatus, string> = {
  working: 'Working',
  waiting: 'Waiting on someone',
  unread: 'Unread',
}

/**
 * A row's one status mark, for the sidebar's right-hand column: a spinner while the agent works,
 * an attention dot while the chat waits on someone, an unread dot otherwise.
 */
const StatusMark = ({ status }: { status: ChatStatus }) => {
  if (status === 'working') {
    return (
      <span role="img" aria-label={LABELS.working} className="flex text-kumo-subtle">
        <Loader size={10} />
      </span>
    )
  }
  return (
    <span
      role="img"
      aria-label={LABELS[status]}
      className={['size-[7px] rounded-full', status === 'waiting' ? 'bg-kumo-warning' : 'bg-kumo-info'].join(' ')}
    />
  )
}

export default StatusMark
