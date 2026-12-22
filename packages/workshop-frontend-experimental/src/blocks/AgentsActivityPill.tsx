import { cn } from '@cloudflare/kumo/utils'
import { DropdownMenu } from '@gadgets/ui'
import { AgentIcon } from '@/components/AgentIcon'
import { FOCUS_RING } from '@/components/focusRing'
import { GadgetIcon } from '@/components/GadgetIcon'
import { gadgetLookOf } from '@/components/gadgetLook'
import { CheckmarkCircle02Icon, PlayIcon, StopIcon } from '@/components/icons'
import { ShimmerText } from '@/components/ShimmerText'
import type { LiveAgentRun } from '@/hooks/useSimulatedAgentRuns'
import { TypingDots } from './TypingDots'

export type AgentsActivityPillProps = {
  runs: LiveAgentRun[]
  /** `'sidebar'` renders a calm row pill in the sidebar; `'header'` renders a compact pill in a gadget header. */
  placement?: 'sidebar' | 'header'
  /** Optional title for the popover (e.g. gadget name when scoped to one gadget). */
  title?: string
  onStopRun: (id: string) => void
  onApproveRun: (id: string) => void
  onStopAll?: () => void
  onClearFinished?: () => void
  onSimulateBurst?: () => void
}

const summaryText = (working: number, waiting: number) => {
  if (working > 0 && waiting > 0) return `${working} running · ${waiting} needs you`
  if (working > 0) return `${working} ${working === 1 ? 'agent' : 'agents'} running`
  if (waiting > 0) return `${waiting} ${waiting === 1 ? 'agent' : 'agents'} waiting`
  return 'Agents'
}

/**
 * Live ambient pill + control-center popover showing background agent runs across workspaces
 * (or scoped to the open gadget when `placement="header"`).
 */
export const AgentsActivityPill = ({
  runs,
  placement = 'sidebar',
  title = 'Background agents',
  onStopRun,
  onApproveRun,
  onStopAll,
  onClearFinished,
  onSimulateBurst,
}: AgentsActivityPillProps) => {
  const working = runs.filter((run) => run.status === 'working')
  const waiting = runs.filter((run) => run.status === 'waiting')
  const finished = runs.filter((run) => run.status === 'done' || run.status === 'stopped')
  const activeCount = working.length + waiting.length
  const label = summaryText(working.length, waiting.length)

  const triggerLabel = (
    <span className="flex min-w-0 flex-1 items-center gap-2">
      <span className="relative flex shrink-0 items-center justify-center text-kumo-default">
        <AgentIcon className="size-4" />
        {waiting.length > 0 && (
          <span
            aria-hidden="true"
            className="absolute -top-0.5 -right-0.5 size-2 rounded-full bg-kumo-warning ring-2 ring-kumo-canvas"
          />
        )}
      </span>
      <span className={cn('min-w-0 truncate text-xs font-medium', activeCount > 0 ? 'text-kumo-default' : 'text-kumo-subtle')}>
        {label}
      </span>
      {working.length > 0 && (
        <TypingDots className="ms-auto h-3.5 shrink-0 rounded-full bg-kumo-base px-1 text-kumo-subtle ring-1 ring-kumo-line" />
      )}
    </span>
  )

  return (
    <DropdownMenu
      triggerVariant="ghost"
      aria-label={label}
      label={triggerLabel}
      side={placement === 'sidebar' ? 'right' : 'bottom'}
      align={placement === 'sidebar' ? 'start' : 'end'}
      triggerClassName={cn(
        placement === 'sidebar'
          ? 'h-9 w-full justify-start rounded-xl px-2.5 bg-kumo-fill/70 hover:bg-kumo-fill'
          : 'h-8 rounded-full px-3 bg-kumo-base ring-1 ring-kumo-line hover:bg-kumo-fill',
      )}
      popupClassName="w-80 max-w-(--available-width)"
    >
      <div className="flex flex-col gap-1 p-1">
        <div className="flex items-center justify-between gap-2 px-2 py-1">
          <span className="text-xs font-medium text-kumo-subtle">{title}</span>
          <div className="flex items-center gap-1">
            {onSimulateBurst && (
              <button
                type="button"
                onClick={onSimulateBurst}
                className={cn(
                  'inline-flex cursor-pointer items-center gap-1 rounded-full bg-kumo-fill px-2 py-0.5 text-xs font-medium text-kumo-default transition-colors hover:bg-kumo-tint',
                  FOCUS_RING,
                )}
              >
                <PlayIcon aria-hidden="true" className="size-3" />
                Simulate 5
              </button>
            )}
            {activeCount > 0 && onStopAll && (
              <button
                type="button"
                onClick={onStopAll}
                className={cn(
                  'cursor-pointer rounded-full px-2 py-0.5 text-xs font-medium text-kumo-subtle transition-colors hover:bg-kumo-fill hover:text-kumo-default',
                  FOCUS_RING,
                )}
              >
                Stop all
              </button>
            )}
          </div>
        </div>

        {activeCount === 0 && finished.length === 0 && (
          <p className="px-2 py-4 text-center text-xs text-kumo-subtle">
            No agents running right now.
          </p>
        )}

        {[...waiting, ...working].map((run) => (
          <div
            key={run.id}
            className="flex items-start gap-2.5 rounded-xl px-2 py-2 transition-colors hover:bg-kumo-fill/70"
          >
            <span className="relative mt-0.5 grid size-7 shrink-0 place-items-center rounded-lg bg-kumo-base ring-1 ring-kumo-line">
              <GadgetIcon {...gadgetLookOf(run.gadgetLook)} className="size-3.5" />
              <span
                aria-hidden="true"
                className={cn(
                  'absolute -right-0.5 -bottom-0.5 size-2 rounded-full ring-2 ring-kumo-base',
                  run.status === 'waiting' ? 'bg-kumo-warning' : 'bg-kumo-brand',
                )}
              />
            </span>
            <div className="min-w-0 flex-1">
              <div className="flex items-center gap-1.5">
                <span className="truncate text-xs font-medium text-kumo-default">{run.agentName}</span>
                <span className="truncate text-[11px] text-kumo-subtle">· {run.gadgetTitle}</span>
              </div>
              {run.status === 'working'
                ? <ShimmerText className="mt-0.5 block truncate text-xs text-kumo-subtle">{run.activity}</ShimmerText>
                : <p className="mt-0.5 truncate text-xs text-kumo-default">{run.activity}</p>}
            </div>
            <div className="flex shrink-0 items-center gap-1 pt-0.5">
              {run.status === 'waiting'
                ? (
                    <button
                      type="button"
                      onClick={() => onApproveRun(run.id)}
                      className={cn(
                        'inline-flex cursor-pointer items-center gap-1 rounded-full bg-kumo-warning-tint px-2 py-1 text-[11px] font-medium text-kumo-default transition-colors hover:bg-kumo-warning/30',
                        FOCUS_RING,
                      )}
                    >
                      <CheckmarkCircle02Icon aria-hidden="true" className="size-3" />
                      Approve
                    </button>
                  )
                : (
                    <button
                      type="button"
                      aria-label={`Stop ${run.agentName}`}
                      onClick={() => onStopRun(run.id)}
                      className={cn(
                        'grid size-6 cursor-pointer place-items-center rounded-full text-kumo-subtle transition-colors hover:bg-kumo-tint hover:text-kumo-default',
                        FOCUS_RING,
                      )}
                    >
                      <StopIcon aria-hidden="true" className="size-3" />
                    </button>
                  )}
            </div>
          </div>
        ))}

        {finished.length > 0 && (
          <div className="mt-1 border-t border-kumo-line/60 pt-1">
            <div className="flex items-center justify-between px-2 py-0.5">
              <span className="text-[11px] font-medium text-kumo-subtle">Recent</span>
              {onClearFinished && (
                <button
                  type="button"
                  onClick={onClearFinished}
                  className={cn(
                    'cursor-pointer rounded-full px-1.5 py-0.5 text-[11px] text-kumo-subtle transition-colors hover:bg-kumo-fill hover:text-kumo-default',
                    FOCUS_RING,
                  )}
                >
                  Clear
                </button>
              )}
            </div>
            {finished.slice(0, 4).map((run) => (
              <div key={run.id} className="flex items-center gap-2 rounded-xl px-2 py-1.5 opacity-70">
                <span className="grid size-6 shrink-0 place-items-center rounded-md bg-kumo-fill">
                  <GadgetIcon {...gadgetLookOf(run.gadgetLook)} className="size-3" />
                </span>
                <div className="min-w-0 flex-1">
                  <span className="block truncate text-xs font-medium text-kumo-default">{run.agentName}</span>
                  <span className="block truncate text-[11px] text-kumo-subtle">{run.activity}</span>
                </div>
              </div>
            ))}
          </div>
        )}
      </div>
    </DropdownMenu>
  )
}
