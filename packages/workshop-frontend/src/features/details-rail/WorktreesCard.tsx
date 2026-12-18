import { GitBranch } from '@phosphor-icons/react'
import type { WorkpieceId, WorktreeSummary } from '@gadgets/workshop-shared/api'
import RailCard from './RailCard'
import RailRow from './RailRow'

/** The chat's worktrees (and those of a run shown over it): title and head commit; each opens its code. */
const WorktreesCard = ({ worktrees, currentId, agentEditingId, onOpen }: {
  worktrees: readonly WorktreeSummary[]
  currentId: WorkpieceId | null
  agentEditingId: WorkpieceId | null
  onOpen: (id: WorkpieceId) => void
}) => {
  if (worktrees.length === 0) return null
  return (
    <RailCard id="worktrees" label="Worktrees" count={worktrees.length}>
      {worktrees.map(worktree => (
        <RailRow
          key={worktree.id}
          title={worktree.title}
          current={worktree.id === currentId}
          onClick={() => onOpen(worktree.id)}
          leading={<GitBranch size={13} />}
          marks={agentEditingId === worktree.id && (
            <span role="img" aria-label="Agent editing" className="size-1.5 shrink-0 animate-pulse rounded-full bg-kumo-brand" />
          )}
          trailing={worktree.headCommit.slice(0, 7)}
        />
      ))}
    </RailCard>
  )
}

export default WorktreesCard
