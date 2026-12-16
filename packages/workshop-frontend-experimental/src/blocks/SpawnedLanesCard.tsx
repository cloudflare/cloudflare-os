import { Badge } from '@cloudflare/kumo'
import { ArrowUpRight01Icon, GitBranchIcon } from '@/components/icons'
import { Card } from '@/components/Card'

export type SpawnedLaneSummary = {
  chatId: number
  title: string
  status: 'running' | 'needs_approval' | 'idle' | 'failed'
  detail?: string
}

export type SpawnedLanesCardProps = {
  lanes: readonly SpawnedLaneSummary[]
  /** Opens the spawned child chat so the user can inspect its transcript or approve pending decisions. */
  onOpenLane: (chatId: number, title: string) => void
}

const BADGE_FOR_STATUS: Record<SpawnedLaneSummary['status'], { label: string; variant: 'info' | 'warning' | 'secondary' | 'error' }> = {
  running: { label: 'Running', variant: 'info' },
  needs_approval: { label: 'Needs approval', variant: 'warning' },
  idle: { label: 'Idle', variant: 'secondary' },
  failed: { label: 'Failed', variant: 'error' },
}


/**
 * Live spawned child lanes for a parent chat: lets the user open any running, paused, or settled
 * child lane directly from the conversation to read its transcript or act on pending approvals.
 */
export const SpawnedLanesCard = ({ lanes, onOpenLane }: SpawnedLanesCardProps) => {
  if (lanes.length === 0) return null
  return (
    <Card className="p-2">
      <div className="flex items-center justify-between px-2 pb-1.5 text-xs font-medium text-kumo-subtle">
        <span className="inline-flex items-center gap-1.5">
          <GitBranchIcon aria-hidden="true" className="size-3.5" />
          Spawned agents
        </span>
        <span>{lanes.length === 1 ? '1 lane' : `${lanes.length} lanes`}</span>
      </div>
      <div className="flex flex-col gap-1">
        {lanes.map((lane) => {
          const badge = BADGE_FOR_STATUS[lane.status]
          return (
            <button
              key={lane.chatId}
              type="button"
              onClick={() => onOpenLane(lane.chatId, lane.title)}
              className="group flex w-full cursor-pointer items-center gap-2.5 rounded-xl p-1.5 pe-3 text-left outline-none hover:bg-kumo-tint focus-visible:ring-2 focus-visible:ring-kumo-ring"
            >
              <span className="grid size-7 shrink-0 place-items-center rounded-lg bg-kumo-fill text-kumo-subtle">
                <GitBranchIcon aria-hidden="true" className="size-4" />
              </span>
              <span className="min-w-0 flex-1">
                <span className="block truncate text-sm font-medium text-kumo-default">{lane.title || 'Untitled agent'}</span>
                {lane.detail && (
                  <span className="block truncate text-xs text-kumo-subtle">{lane.detail}</span>
                )}
              </span>
              <Badge variant={badge.variant}>{badge.label}</Badge>
              <ArrowUpRight01Icon
                aria-hidden="true"
                weight="bold"
                className="size-4 shrink-0 text-kumo-subtle group-hover:text-kumo-default"
              />
            </button>
          )
        })}
      </div>
    </Card>
  )
}
