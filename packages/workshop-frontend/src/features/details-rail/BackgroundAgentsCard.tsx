import { Fragment } from 'react'
import { Robot } from '@phosphor-icons/react'
import type { AgentSpawnerInfo, AiChatMetadata, WorkpieceId } from '@gadgets/workshop-shared/api'
import RailCard from './RailCard'
import RailRow, { RailDot } from './RailRow'

// A model id's last segment: `@cf/zai-org/glm-5.3` is `glm-5.3`. The tooltip has the whole id.
const shortModel = (spawner: AgentSpawnerInfo) =>
  (spawner.modelName ?? spawner.config.modelId)?.split('/').pop() ?? 'no model'

/** A spawner's runs among the workspace's chats. */
export const runsOf = (spawner: Pick<AgentSpawnerInfo, 'id'>, chats: readonly AiChatMetadata[]) =>
  chats.filter(chat => chat.spawnerId === spawner.id)

const tooltipOf = (spawner: AgentSpawnerInfo, runs: number, gadgetTitleOf: (id: WorkpieceId) => string | undefined) => [
  spawner.config.displayName,
  `Model: ${spawner.modelName ?? spawner.config.modelId ?? 'none (runs wait for a person)'}`,
  `${runs} ${runs === 1 ? 'run' : 'runs'}`,
  ...spawner.bindings.map(binding => `Bound as ${binding.name} in ${gadgetTitleOf(binding.gadgetId) ?? `gadget ${binding.gadgetId}`}`),
  ...(spawner.env ?? []).map(entry => `Runs get ${entry.name}: ${entry.targetTitle}`),
].join('\n')

/**
 * The project's background agents: each one's name, its run count, and under it the names gadgets
 * bind it under and its model (the bindings its runs are given are in the tooltip and the
 * pane). A row opens the agent in the pane: its configuration and its runs.
 */
const BackgroundAgentsCard = ({ spawners, chats, waitingRunIds, gadgetTitleOf, currentId, onOpen }: {
  spawners: readonly AgentSpawnerInfo[]
  /** The workspace's chats, which hold the runs. */
  chats: readonly AiChatMetadata[]
  /** Runs with an action or a decision waiting on the user. */
  waitingRunIds: ReadonlySet<number>
  gadgetTitleOf: (id: WorkpieceId) => string | undefined
  /** The agent the pane shows, if any. */
  currentId: WorkpieceId | null
  onOpen: (id: WorkpieceId) => void
}) => {
  if (spawners.length === 0) return null
  return (
    <RailCard id="background-agents" label="Background agents" count={spawners.length} defaultCollapsed>
      {spawners.map(spawner => {
        const runs = runsOf(spawner, chats)
        const waiting = runs.some(run => waitingRunIds.has(run.id) || run.awaitingDecision)
        return (
          <RailRow
            key={spawner.id}
            title={spawner.config.displayName}
            tooltip={tooltipOf(spawner, runs.length, gadgetTitleOf)}
            current={spawner.id === currentId}
            onClick={() => onOpen(spawner.id)}
            leading={<Robot size={13} />}
            marks={waiting && <RailDot tone="warning" label="A run waits on you" />}
            trailing={`${runs.length} ${runs.length === 1 ? 'run' : 'runs'}`}
            detail={(
              <>
                {spawner.bindings.map(binding => (
                  <Fragment key={`${binding.gadgetId}:${binding.name}`}>
                    <span className="font-mono text-kumo-subtle">{binding.name}</span>
                    {` in ${gadgetTitleOf(binding.gadgetId) ?? `gadget ${binding.gadgetId}`} · `}
                  </Fragment>
                ))}
                <span className="font-mono">{shortModel(spawner)}</span>
              </>
            )}
          />
        )
      })}
    </RailCard>
  )
}

export default BackgroundAgentsCard
