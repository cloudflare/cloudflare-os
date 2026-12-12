import { HeaderBubble } from '@gadgets/ui'
import { AgentCrew } from '@/blocks/AgentCrew'
import { crewOf, crewWords } from './gadgetCrew'
import { useLiveRuns } from './useLiveRuns'
import { useWorkspaceAgents } from './useWorkspaceAgents'

export type GadgetAgentsProps = {
  workspaceId: string
  gadgetId: number
  /** Goes to a run's conversation. */
  onOpenRun: (chatId: number) => void
  /** Goes to an agent's own page, for one with no run to go to. */
  onOpenAgent: (agentKey: string) => void
}

// How many runs at work are watched at once, each over a connection of its own: as many as have a cloud.
const WATCHED = 3

/**
 * The agents a gadget starts, in its header (`AgentCrew`), live: who is at work, waiting on the
 * user or failed, as the workspace's agents say (`useWorkspaceAgents`), and what those at work
 * are doing, from each run's own conversation, watched for as long as it works (`useLiveRuns`).
 * Only the first few at work are watched, however many there are; the others say what their run
 * is called. Nothing for a gadget that starts none. The caller keys it by the gadget.
 *
 * An agent goes to its run: the one that waits, works or failed, or its latest. Only one that has
 * not run goes to the agent's page.
 */
export const GadgetAgents = ({ workspaceId, gadgetId, onOpenRun, onOpenAgent }: GadgetAgentsProps) => {
  const { state } = useWorkspaceAgents(workspaceId)
  const crew = state.status === 'ready' ? crewOf(state.agents, gadgetId) : []
  const live = useLiveRuns(workspaceId, crew.flatMap((member) => (member.state === 'working' && member.run ? [member.run.chatId] : [])).slice(0, WATCHED))
  if (crew.length === 0) return null
  return (
    <HeaderBubble origin="end" className="me-1.5">
      <AgentCrew
        agents={crew.map((member) => {
          const run = member.state === 'working' && member.run ? live.get(member.run.chatId) : undefined
          return { key: member.key, name: member.name, state: member.state, detail: crewWords(member), words: run?.words, steps: run?.steps }
        })}
        onOpenAgent={(key) => {
          const member = crew.find((one) => one.key === key)
          if (member?.run) onOpenRun(member.run.chatId)
          else onOpenAgent(key)
        }}
      />
    </HeaderBubble>
  )
}
