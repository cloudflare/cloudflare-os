import { useState } from 'react'
import type { SidebarRuns } from './sidebarModel'
import SidebarRow from './SidebarRow'
import SidebarChatRow from './SidebarChatRow'
import StatusMark from './StatusMark'
import DisclosureCaret from './DisclosureCaret'

/**
 * A project's Runs row, last in it and collapsed by default: the runs of its background agents,
 * grouped by agent, newest first. It starts expanded down to the run that is open, if any.
 */
const SidebarRunsRow = ({ runs, selectedRun, now }: {
  runs: SidebarRuns
  /** The chat id of the run on screen, in this project. */
  selectedRun: number | undefined
  now: number
}) => {
  const agentOf = (chatId: number | undefined) =>
    runs.agents.find((agent) => agent.runs.some((run) => run.chatId === chatId))?.key
  const [expanded, setExpanded] = useState(() => agentOf(selectedRun) !== undefined)
  const [expandedAgents, setExpandedAgents] = useState<ReadonlySet<string>>(() => {
    const key = agentOf(selectedRun)
    return new Set(key === undefined ? [] : [key])
  })
  const toggleAgent = (key: string) => setExpandedAgents((previous) => {
    const next = new Set(previous)
    if (!next.delete(key)) next.add(key)
    return next
  })

  return (
    <>
      <SidebarRow
        depth={1}
        leading={<DisclosureCaret expanded={expanded} />}
        title={<span className="min-w-0 truncate text-kumo-subtle">Runs</span>}
        trailing={runs.count}
        status={runs.attention && <StatusMark status="waiting" />}
        renderMain={(props) => (
          <button {...props} type="button" aria-expanded={expanded} onClick={() => setExpanded(!expanded)} />
        )}
      />
      {expanded && runs.agents.map((agent) => {
        const agentExpanded = expandedAgents.has(agent.key)
        return (
          <div key={agent.key} className="contents">
            <SidebarRow
              depth={2}
              leading={<DisclosureCaret expanded={agentExpanded} />}
              title={agent.name || 'Background agent'}
              trailing={agent.runs.length}
              status={agent.attention && <StatusMark status="waiting" />}
              renderMain={(props) => (
                <button {...props} type="button" aria-expanded={agentExpanded} onClick={() => toggleAgent(agent.key)} />
              )}
            />
            {agentExpanded && agent.runs.map((run) => (
              <SidebarChatRow
                key={run.chatId}
                chat={run}
                kind="run"
                depth={3}
                selected={run.chatId === selectedRun}
                now={now}
              />
            ))}
          </div>
        )
      })}
    </>
  )
}

export default SidebarRunsRow
