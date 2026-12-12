import { useEffect, useState } from 'react'
import { AnimatePresence, motion } from 'motion/react'
import { cn } from '@cloudflare/kumo/utils'
import { DropdownMenu, useReducedMotion } from '@gadgets/ui'
import { Mascot } from '@/components/mascot/Mascot'
import type { MascotEmotion } from '@/components/mascot/mascotMotion'
import { ShimmerSwitchText } from '@/components/ShimmerSwitchText'
import { AgentCrewRow, type AgentCrewRowProps, type AgentCrewState } from './AgentCrewRow'

/** One of a gadget's agents, as its header draws it and its card lists it. */
export type CrewAgent = Pick<AgentCrewRowProps, 'name' | 'state' | 'detail' | 'words' | 'steps'> & { key: string }

export type AgentCrewProps = {
  /** The agents the gadget starts, in the order they keep in the header. At least one. */
  agents: readonly CrewAgent[]
  /** Goes to what matters of that agent: its run that waits, works or failed, or its latest, or else the agent itself. */
  onOpenAgent: (key: string) => void
}

// A cloud for each of this many at once, and how many more beyond them.
const CLOUDS = 3
// How long one that has just finished smiles before it goes back to rest.
const CHEERS_FOR = 1600
// How long the header says who has started, and what it is doing, before it is the cloud alone.
const ANNOUNCED_FOR = 4000
// What wants the user first, then what works, then what failed: the order the menu is read in.
const ORDER: Record<AgentCrewState, number> = { waiting: 0, working: 1, failed: 2, resting: 3 }
const NAMES = new Intl.ListFormat('en', { type: 'conjunction' })
const SAID: Partial<Record<AgentCrewState, string>> = { working: 'is working', waiting: 'is waiting on you', failed: 'failed' }
const COUNTED: [AgentCrewState, string][] = [['waiting', 'waiting on you'], ['working', 'working'], ['failed', 'failed']]

const GONE = { width: 0, opacity: 0 }
const HERE = { width: 'auto', opacity: 1 }
const NO_DOT = { scale: 0 }
const A_DOT = { scale: 1 }
const TRANSITION = { duration: 0.3, ease: [0, 0, 0.2, 1] } as const

const keysOf = (agents: readonly CrewAgent[], state: AgentCrewState) => agents.filter((agent) => agent.state === state).map(({ key }) => key)

/**
 * What has just happened among the agents, each for a moment: the one that started work, which
 * the header then names, and those that finished, which smile. One at work as the header is first
 * drawn has started as far as whoever looks can tell. A run that ends wanting the user, or
 * failed, is not finished with.
 */
const useCrewMoments = (agents: readonly CrewAgent[]) => {
  const working = keysOf(agents, 'working')
  const [seen, setSeen] = useState(() => ({ working, cheering: [] as string[], announced: working.at(0) }))
  if (working.join() !== seen.working.join()) {
    const resting = keysOf(agents, 'resting')
    const started = working.find((key) => !seen.working.includes(key))
    const finished = seen.working.filter((key) => resting.includes(key))
    setSeen({
      working,
      cheering: [...seen.cheering.filter((key) => !working.includes(key)), ...finished],
      announced: started ?? (seen.announced !== undefined && working.includes(seen.announced) ? seen.announced : undefined),
    })
  }
  const { cheering, announced } = seen
  useEffect(() => {
    if (cheering.length === 0) return
    const timer = setTimeout(() => setSeen((now) => ({ ...now, cheering: now.cheering.filter((key) => !cheering.includes(key)) })), CHEERS_FOR)
    return () => clearTimeout(timer)
  }, [cheering])
  useEffect(() => {
    if (announced === undefined) return
    const timer = setTimeout(() => setSeen((now) => (now.announced === announced ? { ...now, announced: undefined } : now)), ANNOUNCED_FOR)
    return () => clearTimeout(timer)
  }, [announced])
  return { cheering, announced }
}

const emotionOf = (agent: CrewAgent | undefined, cheers: boolean): MascotEmotion => {
  if (cheers) return 'happy'
  if (agent?.state === 'working') return 'thinking'
  return agent?.state === 'failed' ? 'sad' : 'idle'
}

const DOT: Partial<Record<AgentCrewState, string>> = { waiting: 'bg-kumo-warning', failed: 'bg-kumo-danger' }

// What the button is called: who has something to say, each by name, or how many of each once
// there are more than have a cloud.
const nameOf = (agents: readonly CrewAgent[]) => {
  const said = agents.flatMap(({ name, state }) => (SAID[state] ? [`${name} ${SAID[state]}`] : []))
  if (said.length === 0) return agents.length > CLOUDS ? `${agents.length} agents, none at work` : `Agents: ${NAMES.format(agents.map(({ name }) => name))}, none at work`
  if (said.length <= CLOUDS) return `Agents: ${NAMES.format(said)}`
  return `Agents: ${NAMES.format(COUNTED.flatMap(([state, words]) => {
    const count = keysOf(agents, state).length
    return count > 0 ? [`${count} ${words}`] : []
  }))}`
}

/**
 * The agents a gadget starts, in its header, as people looking at it are (`AvatarStack`): a cloud
 * for each that has something to say, which acts it out as the Workshop's own does in a chat. It
 * billows for as long as its run works, and stays a cloud as the run writes, since the dots it
 * types with in a chat would read as more to come among others. It smiles for a moment once it
 * is done, is sad where its latest run failed, and has the dot of what wants the user on its
 * corner while a run waits on them or failed. With none to say anything there is one cloud, at
 * rest, which is the first to wake: the header always has the way to them.
 *
 * As a run starts, the header names its agent and says what it is doing, in the chat's words, for
 * a moment, then is the clouds alone again; a run waiting on the user says so for as long as it
 * does. The clouds are the button of a menu, as the header's others are, which lists the agents
 * (`AgentCrewRow`): those with something to say, what wants the user first, each saying how it
 * stands and, at work, what it is doing as it does it, then those at rest, a line each, under a
 * rule. Choosing one goes to its run's conversation. Nothing is answered or stopped here: that is
 * the conversation's.
 *
 * However many there are, the header is three clouds at most and a count of the rest, which comes
 * and goes as a cloud does, and the menu scrolls.
 */
export const AgentCrew = ({ agents, onOpenAgent }: AgentCrewProps) => {
  const { cheering, announced } = useCrewMoments(agents)
  const transition = useReducedMotion() ? { duration: 0 } : TRANSITION
  // A cloud for each with something to say, and for one just done, while it smiles.
  const shownAs = agents.filter(({ key, state }) => state !== 'resting' || cheering.includes(key))
  const clouds: (CrewAgent | undefined)[] = shownAs.length > 0 ? shownAs.slice(0, CLOUDS) : [undefined]
  const more = shownAs.length - clouds.length
  // The menu: those with something to say, what wants the user first, then the rest, apart.
  const active = agents.filter(({ state }) => state !== 'resting').toSorted((a, b) => ORDER[a.state] - ORDER[b.state])
  const resting = agents.filter(({ state }) => state === 'resting')
  const row = (of: readonly CrewAgent[]) => of.map(({ key, ...agent }) => <AgentCrewRow key={key} {...agent} onSelect={() => onOpenAgent(key)} />)

  // What the header says beside the clouds: that a run waits on the user, or else who has just started.
  const waiting = agents.some(({ state }) => state === 'waiting')
  const starter = waiting ? undefined : agents.find(({ key, state }) => key === announced && state === 'working')
  const says = waiting ? { name: 'Needs you', words: undefined, waiting } : starter && { name: starter.name, words: starter.words, waiting }
  // Kept as it goes, so that the words are still there to draw back in.
  const [said, setSaid] = useState(says)
  if (says && (says.name !== said?.name || says.words !== said.words)) setSaid(says)
  const shown = says ?? said
  // Named by what it says first, where it says anything: what is read on it is what it is asked for by.
  const saying = says && (says.words ? `${says.name} · ${says.words}` : says.name)

  return (
    <DropdownMenu
      aria-label={saying ? `${saying}. ${nameOf(agents)}` : nameOf(agents)}
      triggerVariant="ghost"
      triggerClassName="gap-0 px-1.5"
      // The clouds stay as they are over the menu: they are what it is of.
      keepTrigger
      align="end"
      label={(
        <>
          <span aria-hidden="true" className="flex items-center">
            <AnimatePresence initial={false}>
              {clouds.map((agent, index) => {
                const dot = agent && DOT[agent.state]
                return (
                  // By its place, not its agent: the first is always there, at rest or at work, so
                  // it wakes and settles where it is, and the others come and go after it.
                  <motion.span key={index} initial={GONE} animate={HERE} exit={GONE} transition={transition} className="relative flex shrink-0 justify-center">
                    <Mascot emotion={emotionOf(agent, agent !== undefined && cheering.includes(agent.key))} reach={0.4} className="w-6" />
                    <AnimatePresence initial={false}>
                      {dot && <motion.span key={dot} initial={NO_DOT} animate={A_DOT} exit={NO_DOT} transition={transition} className={cn('absolute right-0 bottom-0 size-2 rounded-full ring-2 ring-kumo-base', dot)} />}
                    </AnimatePresence>
                  </motion.span>
                )
              })}
              {more > 0 && (
                <motion.span key="more" initial={GONE} animate={HERE} exit={GONE} transition={transition} className="flex shrink-0 overflow-hidden">
                  <span className="ps-1 text-xs font-medium text-kumo-subtle tabular-nums">+{more}</span>
                </motion.span>
              )}
            </AnimatePresence>
          </span>
          {/* Grown out of the clouds and drawn back in, as a workspace's title is from its icon. */}
          <span className={cn('grid min-w-0 transition-[grid-template-columns] duration-300 ease-out motion-reduce:transition-none', says ? 'grid-cols-[1fr]' : 'grid-cols-[0fr]')}>
            <span className="min-w-0 overflow-hidden">
              {shown && (
                <span className="flex max-w-48 items-baseline gap-1 ps-1.5 pe-1 text-sm font-normal whitespace-nowrap">
                  <span className={cn('shrink-0 font-medium', shown.waiting ? 'text-kumo-warning' : 'text-kumo-default')}>{shown.name}</span>
                  {shown.words && (
                    <>
                      <span className="text-kumo-subtle">·</span>
                      <span className="min-w-0"><ShimmerSwitchText truncate className="text-kumo-subtle">{shown.words}</ShimmerSwitchText></span>
                    </>
                  )}
                </span>
              )}
            </span>
          </span>
        </>
      )}
    >
      {row(active)}
      {active.length > 0 && resting.length > 0 && <DropdownMenu.Separator />}
      {row(resting)}
    </DropdownMenu>
  )
}
