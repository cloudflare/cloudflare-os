import { HeaderBubble } from '@gadgets/ui'
import { AgentCrew } from '@/blocks/AgentCrew'
import { AgentInvite } from '@/blocks/AgentInvite'
import { crewOf, crewWords } from './gadgetCrew'
import { useLiveRuns } from './useLiveRuns'
import { useWorkspaceAgents } from './useWorkspaceAgents'

export type GadgetAgentsProps = {
  workspaceId: string
  gadgetId: number
  /** Goes to an agent's page, with the gadget kept beside it. */
  onOpenAgent: (agentKey: string) => void
  /** Asks for an agent for it, in a chat. Left out, a gadget that starts none has nothing in its header. */
  onAddAgent?: () => void
}

// How many runs at work are watched at once, each over a connection of its own: as many as have a cloud.
const WATCHED = 3

/**
 * The agents a gadget starts, in its header (`AgentCrew`), live: who is at work, waiting on the
 * user or failed, as the workspace's agents say (`useWorkspaceAgents`), and what those at work
 * are doing, from each run's own conversation, watched for as long as it works (`useLiveRuns`).
 * Only the first few at work are watched, however many there are. A gadget that starts none
 * offers to ask for one (`AgentInvite`), once that is known, where it is given the way to; else
 * nothing. The caller keys it by the gadget.
 *
 * The clouds go to its agent's page, or with several, offer them to choose from.
 */
export const GadgetAgents = ({ workspaceId, gadgetId, onOpenAgent, onAddAgent }: GadgetAgentsProps) => {
  const { state } = useWorkspaceAgents(workspaceId)
  const crew = state.status === 'ready' ? crewOf(state.agents, gadgetId) : []
  const live = useLiveRuns(workspaceId, crew.flatMap((member) => (member.state === 'working' && member.run ? [member.run.chatId] : [])).slice(0, WATCHED))
  if (crew.length === 0) {
    // Once its agents are set up as well as listed, which is when none means none.
    return state.status === 'ready' && state.setUpRead && onAddAgent ? <HeaderBubble origin="end" className="me-1.5"><AgentInvite onAsk={onAddAgent} /></HeaderBubble> : null
  }
  return (
    <HeaderBubble origin="end" className="me-1.5">
      <AgentCrew
        agents={crew.map((member) => ({
          key: member.key,
          name: member.name,
          state: member.state,
          words: member.state === 'working' && member.run ? live.get(member.run.chatId)?.words : undefined,
          detail: crewWords(member),
        }))}
        onOpen={onOpenAgent}
      />
    </HeaderBubble>
  )
}
