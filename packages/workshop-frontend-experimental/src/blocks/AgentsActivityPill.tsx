import { useState } from 'react'
import { cn } from '@cloudflare/kumo/utils'
import { DropdownMenu } from '@gadgets/ui'
import { AgentIcon } from '@/components/AgentIcon'
import { FOCUS_RING } from '@/components/focusRing'
import { ArrowDown01Icon, PlayIcon } from '@/components/icons'
import type { LiveAgentRun } from '@/hooks/useSimulatedAgentRuns'

export type AgentsActivityPillProps = {
  runs: LiveAgentRun[]
  /** `'sidebar'` renders an inline expandable `NavRow` in the sidebar; `'header'` renders a compact circular header button. */
  placement?: 'sidebar' | 'header'
  /** Optional title for the header popover (e.g. gadget name when scoped to one gadget). */
  title?: string
  onStopRun: (id: string) => void
  onApproveRun: (id: string) => void
  onStopAll?: () => void
  onClearFinished?: () => void
  onSimulateBurst?: () => void
}

/**
 * Unified Agents control:
 * - In the sidebar: a `NavRow` peer of `Workspaces` / `Library` that expands inline (matching the
 *   homepage Activity bar), with no jarring flyout popover.
 * - In a gadget header: compact circular header button with a corner count badge when active.
 */
export const AgentsActivityPill = ({
  runs,
  placement = 'sidebar',
  title = 'Agents',
  onStopRun,
  onApproveRun,
  onStopAll,
  onClearFinished,
  onSimulateBurst,
}: AgentsActivityPillProps) => {
  const [expanded, setExpanded] = useState(false)
  const working = runs.filter((run) => run.status === 'working')
  const waiting = runs.filter((run) => run.status === 'waiting')
  const finished = runs.filter((run) => run.status === 'done' || run.status === 'stopped')
  const active = [...waiting, ...working]
  const activeCount = active.length

  const ariaLabel = activeCount > 0
    ? `Agents, ${activeCount} active${waiting.length > 0 ? `, ${waiting.length} waiting` : ''}`
    : 'Agents'

  if (placement === 'sidebar') {
    return (
      <div className="flex flex-col">
        <button
          type="button"
          aria-expanded={expanded}
          aria-label={ariaLabel}
          onClick={() => setExpanded((open) => !open)}
          className={cn(
            'flex w-full cursor-pointer items-center gap-2.5 rounded-2xl p-2 pr-3 text-left text-(length:--control-text) font-medium text-kumo-default transition-colors hover:bg-kumo-fill',
            expanded && 'bg-kumo-fill/70',
            FOCUS_RING,
          )}
        >
          <span className="grid size-(--control-size) shrink-0 place-items-center rounded-full bg-kumo-base ring-1 ring-kumo-line">
            <AgentIcon aria-hidden="true" className="size-[1.125em]" />
          </span>
          <span className="min-w-0 flex-1 truncate">Agents</span>
          {activeCount > 0 && (
            <span
              aria-hidden="true"
              className={cn(
                'grid h-5 min-w-5 shrink-0 place-items-center rounded-full px-1.5 text-xs/none font-medium tabular-nums',
                waiting.length > 0
                  ? 'bg-kumo-warning-tint text-kumo-default'
                  : 'bg-kumo-fill text-kumo-subtle',
              )}
            >
              {activeCount}
            </span>
          )}
          <ArrowDown01Icon
            weight="bold"
            aria-hidden="true"
            className={cn(
              'size-3 shrink-0 text-kumo-subtle transition-transform duration-200 ease-out motion-reduce:transition-none',
              expanded && 'rotate-180',
            )}
          />
        </button>

        <div
          className={cn(
            'grid transition-[grid-template-rows] duration-200 ease-out motion-reduce:transition-none',
            expanded ? 'grid-rows-[1fr]' : 'grid-rows-[0fr]',
          )}
        >
          <div className="overflow-hidden">
            <div className="mt-1 mb-1.5 flex max-h-56 flex-col gap-0.5 overflow-y-auto rounded-2xl bg-kumo-fill/55 p-1.5 [scrollbar-width:none]">
              <div className="flex items-center justify-between gap-2 px-2 py-1">
                <span className="text-[11px] font-medium text-kumo-subtle">
                  {activeCount > 0 ? `${activeCount} active` : 'Idle'}
                </span>
                <div className="flex items-center gap-2">
                  {onSimulateBurst && (
                    <button
                      type="button"
                      onClick={onSimulateBurst}
                      className={cn(
                        'inline-flex cursor-pointer items-center gap-1 rounded-full px-1.5 py-0.5 text-[11px] text-kumo-subtle transition-colors hover:bg-kumo-fill hover:text-kumo-default',
                        FOCUS_RING,
                      )}
                    >
                      <PlayIcon aria-hidden="true" className="size-2.5" />
                      Simulate 5
                    </button>
                  )}
                  {activeCount > 0 && onStopAll && (
                    <button
                      type="button"
                      onClick={onStopAll}
                      className={cn(
                        'cursor-pointer rounded-full px-1.5 py-0.5 text-[11px] text-kumo-subtle transition-colors hover:bg-kumo-fill hover:text-kumo-default',
                        FOCUS_RING,
                      )}
                    >
                      Stop all
                    </button>
                  )}
                </div>
              </div>

              {activeCount === 0 && (
                <p className="px-2 py-2.5 text-center text-xs text-kumo-subtle">No active agents</p>
              )}

              {active.map((run) => (
                <div
                  key={run.id}
                  className="group/task flex items-center gap-2 rounded-xl px-2 py-1.5 text-xs transition-colors hover:bg-kumo-fill"
                >
                  <span
                    aria-hidden="true"
                    className={cn(
                      'size-1.5 shrink-0 rounded-full',
                      run.status === 'waiting' ? 'bg-kumo-warning' : 'bg-kumo-brand',
                    )}
                  />
                  <div className="min-w-0 flex-1">
                    <div className="truncate font-medium text-kumo-default">{run.agentName}</div>
                    <div className="truncate text-[11px] text-kumo-subtle">{run.gadgetTitle}</div>
                  </div>
                  {run.status === 'waiting'
                    ? (
                        <button
                          type="button"
                          onClick={() => onApproveRun(run.id)}
                          className={cn(
                            'shrink-0 cursor-pointer rounded-full bg-kumo-base px-2 py-0.5 text-[11px] font-medium text-kumo-default ring-1 ring-kumo-line transition-colors hover:bg-kumo-tint',
                            FOCUS_RING,
                          )}
                        >
                          Approve
                        </button>
                      )
                    : (
                        <button
                          type="button"
                          onClick={() => onStopRun(run.id)}
                          className={cn(
                            'shrink-0 cursor-pointer rounded-full px-1.5 py-0.5 text-[11px] text-kumo-subtle opacity-0 transition-opacity hover:bg-kumo-tint hover:text-kumo-default group-hover/task:opacity-100 focus-visible:opacity-100',
                            FOCUS_RING,
                          )}
                        >
                          Stop
                        </button>
                      )}
                </div>
              ))}

              {finished.length > 0 && (
                <div className="mt-0.5 border-t border-kumo-line/60 pt-1">
                  <div className="flex items-center justify-between px-2 py-0.5">
                    <span className="text-[11px] text-kumo-subtle">Recent</span>
                    {onClearFinished && (
                      <button
                        type="button"
                        onClick={onClearFinished}
                        className={cn('cursor-pointer text-[11px] text-kumo-subtle hover:text-kumo-default', FOCUS_RING)}
                      >
                        Clear
                      </button>
                    )}
                  </div>
                  {finished.slice(0, 3).map((run) => (
                    <div key={run.id} className="flex items-center justify-between gap-2 px-2 py-1 text-[11px] text-kumo-subtle">
                      <span className="truncate">{run.agentName}</span>
                      <span className="shrink-0 opacity-70">{run.status === 'done' ? 'Done' : 'Stopped'}</span>
                    </div>
                  ))}
                </div>
              )}
            </div>
          </div>
        </div>
      </div>
    )
  }

  return (
    <DropdownMenu
      triggerVariant="ghost"
      aria-label={ariaLabel}
      label={(
        <span className="relative grid size-full place-items-center">
          <AgentIcon aria-hidden="true" className="size-[1.125em]" />
          {activeCount > 0 && (
            <span
              aria-hidden="true"
              className={cn(
                'pointer-events-none absolute -top-1 -right-1 grid h-4 min-w-4 place-items-center rounded-full px-1 text-[10px]/none font-medium tabular-nums ring-2 ring-kumo-base',
                waiting.length > 0
                  ? 'bg-kumo-warning-tint text-kumo-default'
                  : 'bg-kumo-contrast text-kumo-inverse',
              )}
            >
              {activeCount}
            </span>
          )}
        </span>
      )}
      side="bottom"
      align="end"
      triggerClassName="size-(--control-size) rounded-full p-0 bg-kumo-base ring-1 ring-kumo-line hover:bg-kumo-fill"
      popupClassName="w-80 max-w-(--available-width)"
    >
      <div className="flex flex-col gap-0.5 p-1">
        <div className="flex items-center justify-between gap-2 px-2.5 py-1.5">
          <span className="text-xs font-medium text-kumo-subtle">{title}</span>
          <div className="flex items-center gap-2.5">
            {onSimulateBurst && (
              <button
                type="button"
                onClick={onSimulateBurst}
                className={cn(
                  'inline-flex cursor-pointer items-center gap-1 rounded-full px-1.5 py-0.5 text-xs text-kumo-subtle transition-colors hover:bg-kumo-fill hover:text-kumo-default',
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
                  'cursor-pointer rounded-full px-1.5 py-0.5 text-xs text-kumo-subtle transition-colors hover:bg-kumo-fill hover:text-kumo-default',
                  FOCUS_RING,
                )}
              >
                Stop all
              </button>
            )}
          </div>
        </div>

        {activeCount === 0 && finished.length === 0 && (
          <p className="px-2.5 py-4 text-center text-xs text-kumo-subtle">No active agents</p>
        )}

        {active.map((run) => (
          <div
            key={run.id}
            className="group/item flex items-center gap-2.5 rounded-xl px-2.5 py-2 transition-colors hover:bg-kumo-fill"
          >
            <span
              aria-hidden="true"
              className={cn(
                'size-1.5 shrink-0 rounded-full',
                run.status === 'waiting' ? 'bg-kumo-warning' : 'bg-kumo-brand',
              )}
            />
            <div className="min-w-0 flex-1">
              <div className="flex items-baseline gap-1.5">
                <span className="truncate text-sm font-medium text-kumo-default">{run.agentName}</span>
                <span className="truncate text-xs text-kumo-subtle">{run.gadgetTitle}</span>
              </div>
              <p className="truncate text-xs text-kumo-subtle">{run.activity}</p>
            </div>
            {run.status === 'waiting'
              ? (
                  <button
                    type="button"
                    onClick={() => onApproveRun(run.id)}
                    className={cn(
                      'shrink-0 cursor-pointer rounded-full bg-kumo-base px-2.5 py-1 text-xs font-medium text-kumo-default ring-1 ring-kumo-line transition-colors hover:bg-kumo-tint',
                      FOCUS_RING,
                    )}
                  >
                    Approve
                  </button>
                )
              : (
                  <button
                    type="button"
                    onClick={() => onStopRun(run.id)}
                    className={cn(
                      'shrink-0 cursor-pointer rounded-full px-2 py-1 text-xs text-kumo-subtle opacity-0 transition-opacity hover:bg-kumo-tint hover:text-kumo-default group-hover/item:opacity-100 focus-visible:opacity-100',
                      FOCUS_RING,
                    )}
                  >
                    Stop
                  </button>
                )}
          </div>
        ))}

        {finished.length > 0 && (
          <div className="mt-1 border-t border-kumo-line/60 pt-1">
            <div className="flex items-center justify-between px-2.5 py-1">
              <span className="text-xs text-kumo-subtle">Recent</span>
              {onClearFinished && (
                <button
                  type="button"
                  onClick={onClearFinished}
                  className={cn('cursor-pointer text-xs text-kumo-subtle hover:text-kumo-default', FOCUS_RING)}
                >
                  Clear
                </button>
              )}
            </div>
            {finished.slice(0, 3).map((run) => (
              <div key={run.id} className="flex items-center justify-between gap-2 px-2.5 py-1.5 text-xs text-kumo-subtle">
                <span className="truncate">{run.agentName}</span>
                <span className="shrink-0 opacity-70">{run.status === 'done' ? 'Done' : 'Stopped'}</span>
              </div>
            ))}
          </div>
        )}
      </div>
    </DropdownMenu>
  )
}
