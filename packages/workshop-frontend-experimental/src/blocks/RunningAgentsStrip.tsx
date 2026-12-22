import { cn } from '@cloudflare/kumo/utils'
import { AgentIcon } from '@/components/AgentIcon'
import { FOCUS_RING } from '@/components/focusRing'
import { GadgetIcon } from '@/components/GadgetIcon'
import { gadgetLookOf } from '@/components/gadgetLook'
import { CheckmarkCircle02Icon, StopIcon } from '@/components/icons'
import type { LiveAgentRun } from '@/hooks/useSimulatedAgentRuns'
import { TypingDots } from './TypingDots'

export type RunningAgentsStripProps = {
  runs: LiveAgentRun[]
  onStopRun: (id: string) => void
  onApproveRun: (id: string) => void
}

/**
 * Airy live strip rendered on `/` above the launcher whenever background agents are running or
 * waiting on the user. Stays completely hidden when idle so the start page stays calm.
 */
export const RunningAgentsStrip = ({
  runs,
  onStopRun,
  onApproveRun,
}: RunningAgentsStripProps) => {
  const active = runs.filter((run) => run.status === 'working' || run.status === 'waiting')
  if (active.length === 0) return null

  return (
    <section aria-label="Running agents" className="flex w-full max-w-lg flex-col gap-2">
      <div className="flex items-center gap-1.5 px-2">
        <AgentIcon aria-hidden="true" className="size-3.5 text-kumo-subtle" />
        <h2 className="text-xs font-medium text-kumo-subtle">
          Running now
          <span className="ml-1.5 tabular-nums opacity-70">{active.length}</span>
        </h2>
      </div>
      <div className="flex flex-wrap gap-1.5 px-1">
        {active.map((run) => (
          <div
            key={run.id}
            className={cn(
              'group/run inline-flex max-w-full items-center gap-2 rounded-full bg-kumo-base py-1 pr-1.5 pl-2 text-xs ring-1 transition-colors',
              run.status === 'waiting' ? 'ring-kumo-warning/60' : 'ring-kumo-line',
            )}
          >
            <span className="flex shrink-0">
              <GadgetIcon {...gadgetLookOf(run.gadgetLook)} className="size-3.5" />
            </span>
            <span className="truncate font-medium text-kumo-default">{run.agentName}</span>
            <span className="hidden truncate text-kumo-subtle sm:inline">{run.activity}</span>
            {run.status === 'waiting'
              ? (
                  <button
                    type="button"
                    onClick={() => onApproveRun(run.id)}
                    className={cn(
                      'inline-flex shrink-0 cursor-pointer items-center gap-1 rounded-full bg-kumo-warning-tint px-2 py-0.5 text-[11px] font-medium text-kumo-default transition-colors hover:bg-kumo-warning/30',
                      FOCUS_RING,
                    )}
                  >
                    <CheckmarkCircle02Icon aria-hidden="true" className="size-3" />
                    Approve
                  </button>
                )
              : (
                  <span className="flex shrink-0 items-center gap-1">
                    <TypingDots className="text-kumo-subtle group-hover/run:hidden" />
                    <button
                      type="button"
                      aria-label={`Stop ${run.agentName}`}
                      onClick={() => onStopRun(run.id)}
                      className={cn(
                        'hidden size-5 cursor-pointer place-items-center rounded-full text-kumo-subtle transition-colors hover:bg-kumo-fill hover:text-kumo-default group-hover/run:grid focus-visible:grid',
                        FOCUS_RING,
                      )}
                    >
                      <StopIcon aria-hidden="true" className="size-3" />
                    </button>
                  </span>
                )}
          </div>
        ))}
      </div>
    </section>
  )
}
