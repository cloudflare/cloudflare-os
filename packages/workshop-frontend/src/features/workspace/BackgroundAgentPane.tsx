import { Fragment, type ReactNode } from 'react'
import type { RpcStub } from 'capnweb'
import type { ActionLogEntry, AgentSpawnerInfo, AiChatMetadata, Overseer, WorkpieceId } from '@gadgets/workshop-shared/api'
import { AgentRunsPane } from '../chat/agents/AgentRunsPane'
import { deriveAgents, type AgentSummary } from '../chat/agents/agentList'

const Fact = ({ label, children }: { label: string; children: ReactNode }) => (
  <div className="flex min-w-0 items-baseline gap-3 py-1 text-[13px] leading-[18px]">
    <span className="w-24 shrink-0 text-[12px] text-kumo-inactive">{label}</span>
    <span className="min-w-0 flex-1 text-kumo-default">{children}</span>
  </div>
)

/**
 * A background agent in the pane: its model, the bindings its runs are given and the gadgets that
 * bind it, then its runs (the existing AgentRunsPane), any of which opens in the centre. Built for
 * a spawner from the workspace's spawner list, so one that has never run is shown too.
 */
const BackgroundAgentPane = ({
  spawner, chats, pending, overseer, workspaceId, restricted, selectedChatId, gadgetTitleOf, onOpenRun,
}: {
  spawner: AgentSpawnerInfo
  /** The workspace's chats, which hold the runs. */
  chats: readonly AiChatMetadata[]
  /** Actions waiting on the user. */
  pending: readonly ActionLogEntry[]
  overseer: RpcStub<Overseer>
  workspaceId: string | undefined
  restricted: boolean
  selectedChatId: number | null
  gadgetTitleOf: (id: WorkpieceId) => string | undefined
  onOpenRun: (chatId: number) => void
}) => {
  const now = new Date()
  const pendingForRun = new Map<number, ActionLogEntry[]>()
  for (const record of pending) {
    if (record.chatId === undefined) continue
    pendingForRun.set(record.chatId, [...pendingForRun.get(record.chatId) ?? [], record])
  }
  const runs = chats
    .filter(chat => chat.spawnerId === spawner.id)
    .toSorted((a, b) => b.lastActive.getTime() - a.lastActive.getTime())
  const agent: AgentSummary = deriveAgents(runs, pendingForRun, now)[0] ?? {
    key: `spawner:${spawner.id}`, name: spawner.config.displayName, runs: [], running: 0,
    attention: undefined, waiting: 0, unread: 0, today: 0, lastRun: now, cost: undefined,
  }
  const env = spawner.env ?? []

  return (
    <div className="flex h-full min-h-0 flex-col">
      <AgentRunsPane
        agent={{ ...agent, name: spawner.config.displayName }}
        now={now}
        workspaceId={workspaceId}
        overseer={overseer}
        pendingForRun={pendingForRun}
        restricted={restricted}
        selectedChatId={selectedChatId}
        onOpenRun={onOpenRun}
        // The live line comes from the chat's own stream, which only the transcript holds.
        activityLineOf={() => undefined}
        details={(
          <section aria-label="Configuration" className="mb-3 border-b border-kumo-line px-1 pb-3">
            <Fact label="Model">
              <span className="font-mono text-[12px]">
                {spawner.modelName ?? spawner.config.modelId ?? 'None: runs wait for a person'}
              </span>
            </Fact>
            <Fact label="Runs are given">
              {env.length === 0 ? <span className="text-kumo-subtle">No bindings</span> : env.map((entry, index) => (
                <Fragment key={entry.name}>
                  {index > 0 && ', '}
                  <span className="font-mono text-[12px]">{entry.name}</span>
                  <span className="text-kumo-subtle"> {entry.targetTitle}</span>
                  {entry.chatId !== undefined && <span className="text-kumo-inactive italic"> proposed</span>}
                </Fragment>
              ))}
            </Fact>
            <Fact label="Bound in">
              {spawner.bindings.length === 0 ? <span className="text-kumo-subtle">No gadget</span> : spawner.bindings.map((binding, index) => (
                <Fragment key={`${binding.gadgetId}:${binding.name}`}>
                  {index > 0 && ', '}
                  <span className="font-mono text-[12px]">{binding.name}</span>
                  <span className="text-kumo-subtle"> in {gadgetTitleOf(binding.gadgetId) ?? `gadget ${binding.gadgetId}`}</span>
                  {binding.chatId !== undefined && <span className="text-kumo-inactive italic"> proposed</span>}
                </Fragment>
              ))}
            </Fact>
            <Fact label="Id">
              <span className="font-mono text-[12px] select-all">{spawner.id}</span>
            </Fact>
          </section>
        )}
      />
    </div>
  )
}

export default BackgroundAgentPane
