import { Tooltip } from '@cloudflare/kumo'
import { branchLabel, branchNeedsAttention, type BranchState } from './branchState'

/**
 * The chat's mode and what its branch holds, always shown: `Auto`, `Review · 2 changed · 3
 * actions`, `Fork · behind mainline`. A dot marks a branch that waits on the user. Opens the
 * details rail, where the branch is described.
 */
const BranchChip = ({ state, onOpen }: { state: BranchState; onOpen: () => void }) => {
  const label = branchLabel(state)
  return (
    <Tooltip
      content="Branch details"
      side="bottom"
      render={(
        <button
          type="button"
          onClick={onOpen}
          aria-label={`Branch: ${label}`}
          className="inline-flex h-6 max-w-[22rem] shrink-0 cursor-pointer items-center gap-1.5 rounded-full border border-kumo-line px-2.5 text-[12px] whitespace-nowrap text-kumo-default transition-colors hover:bg-kumo-tint focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-kumo-ring"
        >
          {branchNeedsAttention(state) && (
            <span aria-hidden="true" className="size-1.5 shrink-0 rounded-full bg-kumo-warning" />
          )}
          <span className="truncate">{label}</span>
        </button>
      )}
    />
  )
}

export default BranchChip
