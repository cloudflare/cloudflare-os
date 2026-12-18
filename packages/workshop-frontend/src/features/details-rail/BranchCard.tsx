import { GitBranch, ListChecks, Robot, Warning } from '@phosphor-icons/react'
import type { AgentSpawnerInfo, AiChatMetadata, WorkpieceId, WorkpieceSummary } from '@gadgets/workshop-shared/api'
import { FormatGlyph } from '../../components/format/FormatVisuals'
import type { BranchState } from '../workspace/branchState'
import RailCard from './RailCard'
import RailRow, { RailDot, RailFact } from './RailRow'

const MODES: Record<BranchState['mode'], { label: string; tooltip: string }> = {
  auto: { label: 'Auto', tooltip: 'Auto: each turn that ends normally is merged, when every action it applies is auto-approvable' },
  review: { label: 'Review', tooltip: 'Review: changes to gadgets wait on this branch until someone merges them' },
  fork: { label: 'Fork', tooltip: 'Fork: as Review, and every gadget opened in the chat runs on its branch' },
}

const Glyph = ({ workpiece }: { workpiece: WorkpieceSummary | undefined }) =>
  workpiece?.type === 'gadget' ? <FormatGlyph output={workpiece.output} size="sm" /> : <GitBranch size={13} />

/**
 * The shown chat's branch: its mode, each workpiece it proposes changes to (opening its Code
 * tab), the gadgets that run on it, its pending actions, whether mainline has moved past one of
 * its pins, and whether its last turn failed or waits on a decision. Merge, Revert and Update
 * from mainline stay in the transcript, where their handlers live.
 */
const BranchCard = ({
  chat, state, workpieces, visibleIds, spawners, currentId, revealSignal, onOpenCode, onOpenWorkpiece, onOpenAgent, onOpenActions,
}: {
  chat: Pick<AiChatMetadata, 'proposedChangeWorkpieces' | 'branchGadgets' | 'lastTurnFailed' | 'awaitingDecision'>
  state: BranchState
  workpieces: ReadonlyMap<WorkpieceId, WorkpieceSummary>
  /** The workpieces the chat can show: a forked branch also runs other chats' drafts, which it can't. */
  visibleIds: ReadonlySet<WorkpieceId>
  /** A proposed change can be to a background agent's bindings. */
  spawners: readonly AgentSpawnerInfo[]
  /** The workpiece the pane shows, if any. */
  currentId: WorkpieceId | null
  revealSignal: number
  onOpenCode: (id: WorkpieceId) => void
  onOpenWorkpiece: (id: WorkpieceId) => void
  onOpenAgent: (id: WorkpieceId) => void
  onOpenActions: () => void
}) => {
  const changed = chat.proposedChangeWorkpieces ?? []
  const runningHere = (chat.branchGadgets ?? []).filter(id => !changed.includes(id) && visibleIds.has(id))
  const spawnerOf = (id: WorkpieceId) => workpieces.has(id) ? undefined : spawners.find(spawner => spawner.id === id)
  const titleOf = (id: WorkpieceId) =>
    workpieces.get(id)?.title ?? spawnerOf(id)?.config.displayName ?? `Workpiece ${id}`
  const mode = MODES[state.mode]
  return (
    <RailCard id="branch" label="Branch" revealSignal={revealSignal}>
      <RailFact
        leading={<GitBranch size={13} />}
        title={mode.label}
        tooltip={mode.tooltip}
        trailing={state.mode === 'fork' ? undefined : (
          <span className="font-sans">{changed.length > 0 || state.actions > 0 ? 'forked' : 'on mainline'}</span>
        )}
      />
      {changed.map(id => {
        const spawner = spawnerOf(id)
        return (
        <RailRow
          key={`changed:${id}`}
          title={titleOf(id)}
          tooltip={spawner
            ? `${titleOf(id)}: proposed changes to the bindings its runs get; opens the background agent`
            : `${titleOf(id)}: proposed changes on this branch; opens its code`}
          current={id === currentId}
          // Neither a workpiece nor a listed agent yet (the agents are still being read): nothing to open.
          disabled={!spawner && !workpieces.has(id)}
          onClick={() => spawner ? onOpenAgent(id) : onOpenCode(id)}
          leading={spawner ? <Robot size={13} /> : <Glyph workpiece={workpieces.get(id)} />}
          marks={<RailDot tone="warning" />}
          trailing={<span className="font-sans">changed</span>}
        />
        )
      })}
      {runningHere.map(id => (
        <RailRow
          key={`running:${id}`}
          title={titleOf(id)}
          tooltip={`${titleOf(id)} runs on this branch: its reads see the chat's pending actions`}
          current={id === currentId}
          onClick={() => onOpenWorkpiece(id)}
          leading={<Glyph workpiece={workpieces.get(id)} />}
          trailing={<span className="font-sans">runs here</span>}
        />
      ))}
      {state.actions > 0 && (
        <RailRow
          title={`${state.actions} ${state.actions === 1 ? 'action' : 'actions'} pending`}
          tooltip="Gatekeeper actions that apply when this branch is merged"
          onClick={onOpenActions}
          leading={<ListChecks size={13} />}
          marks={<RailDot tone="warning" />}
        />
      )}
      {state.behindMainline && (
        <RailFact
          leading={<RailDot tone="warning" />}
          title="Behind mainline"
          tooltip="A gadget's mainline has moved past this branch's pin: update from mainline (in the transcript) before merging"
        />
      )}
      {chat.lastTurnFailed && (
        <RailFact leading={<Warning size={13} className="text-kumo-danger" />} title="Last turn failed"
          tooltip="The agent's last turn ended on an error; see the transcript" />
      )}
      {chat.awaitingDecision && (
        <RailFact leading={<RailDot tone="warning" />} title="Waiting on a decision"
          tooltip="The agent stopped for a decision only a person can make; see the transcript" />
      )}
    </RailCard>
  )
}

export default BranchCard
