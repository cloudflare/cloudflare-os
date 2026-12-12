import { useState } from 'react'
import { cn } from '@cloudflare/kumo/utils'
import { DropdownMenu } from '@gadgets/ui'
import { ShimmerSwitchText } from '@/components/ShimmerSwitchText'
import { AgentMark } from './AgentMark'

/** How one of a gadget's agents stands: a run at work, a run waiting on a person, its latest run failed, or none of these. */
export type AgentCrewState = 'working' | 'waiting' | 'failed' | 'resting'

export type AgentCrewRowProps = {
  name: string
  state: AgentCrewState
  /** How it stands, in words: the run it is at work on ("Reply to Sam"), or when it last ran. */
  detail: string
  /** What it is doing now, in the chat's words ("Reading your project"), while its run at work is watched. */
  words?: string
  /** The last few steps that run took, oldest first, each as its conversation calls it. */
  steps?: readonly { key: string; label: string }[]
  /** Goes to its run's conversation, or to the agent's own page where no run is what matters. */
  onSelect: () => void
}

const DOT: Partial<Record<AgentCrewState, string>> = { waiting: 'bg-kumo-warning', failed: 'bg-kumo-danger' }
const TONE: Record<AgentCrewState, string> = { working: 'text-kumo-subtle', waiting: 'text-kumo-warning', failed: 'text-kumo-danger', resting: 'text-kumo-subtle' }
const DETAIL = 'text-(length:--menu-detail-text) leading-(--menu-detail-line)'

/**
 * One of a gadget's agents, as an item of the menu under its header's clouds (`AgentCrew`): its
 * mark, which smiles at the pointer, and its name. One with something to say has how it stands
 * under its name, as an item's description is, in the colour of what wants the user, with a dot
 * on the mark's corner in that colour; one at work then says what it is doing as its conversation
 * does, in miniature: the last few steps it took, and what it is doing now, shimmering. One at
 * rest is a single line, when it last ran at its end, so that many of them are a list to run an
 * eye down. Its text is as wide as any item's description, so that the menu keeps its width as
 * what is said changes. Choosing it goes to its run, or to the agent.
 */
export const AgentCrewRow = ({ name, state, detail, words, steps = [], onSelect }: AgentCrewRowProps) => {
  const [greeting, setGreeting] = useState(false)
  const dot = DOT[state]
  return (
    <DropdownMenu.Item label={name} onSelect={onSelect}>
      <span className={cn('flex gap-3', state === 'resting' ? 'items-center' : 'items-start')} onPointerEnter={() => setGreeting(true)} onPointerLeave={() => setGreeting(false)}>
        <span aria-hidden="true" className="relative shrink-0">
          <AgentMark size="small" state={state === 'working' ? 'working' : state === 'failed' ? 'failed' : 'idle'} greeting={greeting} />
          {dot && <span className={cn('absolute -right-0.5 -bottom-0.5 size-2 rounded-full ring-2 ring-kumo-base', dot)} />}
        </span>
        {state === 'resting' ? (
          <span className="flex w-60 min-w-0 items-baseline gap-3">
            <span className="truncate">{name}</span>
            <span className={cn('ms-auto shrink-0', DETAIL, TONE[state])}>{detail}</span>
          </span>
        ) : (
          <span className="flex w-60 min-w-0 flex-col">
            <span className="truncate">{name}</span>
            <span className={cn('line-clamp-2', DETAIL, TONE[state])}>{detail}</span>
            {(steps.length > 0 || words) && (
              <span className={cn('mt-1.5 flex min-w-0 flex-col gap-0.5 text-kumo-subtle', DETAIL)}>
                {steps.map(({ key, label }) => <span key={key} className="truncate">{label}</span>)}
                {words && <ShimmerSwitchText truncate className="text-kumo-default motion-reduce:text-kumo-subtle">{words}</ShimmerSwitchText>}
              </span>
            )}
          </span>
        )}
      </span>
    </DropdownMenu.Item>
  )
}
