import { useEffect, useState } from 'react'
import { Button, DropdownMenu } from '@gadgets/ui'
import { AgentCrew, type CrewAgent } from '@/blocks/AgentCrew'
import { AgentCrewRow } from '@/blocks/AgentCrewRow'
import { AgentInvite } from '@/blocks/AgentInvite'
import { WRITING } from '@/chat/statusWords'
import { useReport } from './previewState'
import { Section } from './Section'

const DRAFTER: CrewAgent = { key: 'drafter', name: 'Drafter', state: 'resting', detail: 'Ran 4 min ago' }
const REFINE: CrewAgent = { key: 'refine', name: 'Refine', state: 'resting', detail: 'Ran 2 hours ago' }
const LEARNER: CrewAgent = { key: 'learner', name: 'Learner', state: 'resting', detail: 'Hasn’t run yet' }

const DRAFTING: CrewAgent = {
  ...DRAFTER,
  state: 'working',
  detail: 'Reply to “Invoice 4471 overdue”',
  words: 'Reading the thread',
  steps: [{ key: 'email', label: 'Read the email' }, { key: 'thread', label: 'Searched Gmail for the thread' }],
}
const REFINING: CrewAgent = { ...REFINE, state: 'working', detail: 'Refine “Lunch on Friday?”', words: WRITING, steps: [{ key: 'edit', label: 'Read your edit' }] }
const WAITING: CrewAgent = { ...LEARNER, state: 'waiting', detail: 'Waiting on you · Learn from this week’s edits' }
const FAILED: CrewAgent = { ...REFINE, state: 'failed', detail: 'Failed 20 min ago' }

// A gadget that starts twenty: most at rest, a few at work, one waiting and one failed.
const MANY: CrewAgent[] = Array.from({ length: 20 }, (_, index): CrewAgent => {
  const name = `${['Drafter', 'Refine', 'Learner', 'Triage', 'Digest'][index % 5]} ${Math.floor(index / 5) + 1}`
  const at = { key: `many-${index}`, name }
  if (index === 3) return { ...WAITING, ...at }
  if (index === 8) return { ...FAILED, ...at }
  if (index % 6 === 1) return { ...DRAFTING, ...at, steps: index === 1 ? DRAFTING.steps : undefined, words: index === 1 ? DRAFTING.words : undefined }
  return { ...at, state: 'resting', detail: index === 19 ? 'Hasn’t run yet' : `Ran ${index + 2} min ago` }
})

const STATES: { title: string; agents: CrewAgent[] }[] = [
  { title: 'At rest', agents: [DRAFTER, REFINE, LEARNER] },
  { title: 'One at work', agents: [DRAFTING, REFINE, LEARNER] },
  { title: 'Two at work', agents: [DRAFTING, REFINING, LEARNER] },
  { title: 'One waiting on the user', agents: [DRAFTING, REFINE, WAITING] },
  { title: 'One failed', agents: [DRAFTER, FAILED, LEARNER] },
  { title: 'More at work than there are clouds', agents: [DRAFTING, REFINING, { ...LEARNER, state: 'working', detail: 'Working' }, { ...DRAFTING, key: 'triage', name: 'Triage' }, { ...DRAFTING, key: 'digest', name: 'Digest' }] },
  { title: 'One agent', agents: [DRAFTER] },
  { title: 'Twenty agents, a few with something to say (the menu scrolls)', agents: MANY },
]

// An email arrives and the Drafter answers it; the user edits another and Refine takes that in;
// the Drafter is done first, then the Learner starts and stops for the user.
const LASTS = 22_000
const playedAt = (t: number): CrewAgent[] => {
  const drafter: CrewAgent = t < 1000 || t >= 11_000 ? { ...DRAFTER, detail: t < 1000 ? DRAFTER.detail : 'Ran just now' } : {
    ...DRAFTING,
    words: t < 3000 ? 'Reading the email' : t < 6000 ? 'Searching Gmail' : t < 8000 ? 'Floating ideas' : WRITING,
    steps: [
      ...(t >= 3000 ? [{ key: 'email', label: 'Read the email' }] : []),
      ...(t >= 6000 ? [{ key: 'thread', label: 'Searched Gmail for the thread' }] : []),
    ],
  }
  const refine: CrewAgent = t < 5000 || t >= 13_000 ? REFINE : { ...REFINING, words: t < 9000 ? 'Reading your edit' : WRITING, steps: t >= 9000 ? REFINING.steps : [] }
  const learner: CrewAgent = t < 15_000 ? LEARNER : t < 17_000 ? { ...LEARNER, state: 'working', detail: 'Learn from this week’s edits', words: 'Reading your edits' } : t < 20_000 ? WAITING : { ...LEARNER, detail: 'Ran just now' }
  return [drafter, refine, learner]
}

/** The agents a gadget starts, in its header: at rest, at work, wanting the user, and a morning of them played through. */
export const AgentCrewPreview = () => {
  const { report, say } = useReport()
  const [started, setStarted] = useState<number>()
  const [t, setT] = useState(0)
  useEffect(() => {
    if (started === undefined) return
    const timer = setInterval(() => {
      const now = performance.now() - started
      if (now < LASTS) return setT(now)
      setT(0)
      setStarted(undefined)
    }, 250)
    return () => clearInterval(timer)
  }, [started])
  const crew = (agents: readonly CrewAgent[]) => (
    <AgentCrew agents={agents} onOpenAgent={(key) => say(`opened ${agents.find((agent) => agent.key === key)?.name}`)} />
  )

  return (
    <>
      <Section title="AgentCrew, played (an email gadget’s agents through a morning: the Drafter starts and is named for a moment, Refine joins it, each finishes with a smile, and the Learner stops for the user; open the clouds’ menu as it goes)">
        <div className="flex w-full max-w-xl items-center gap-3">
          <Button variant="secondary" onClick={() => setStarted(performance.now())} disabled={started !== undefined}>Play</Button>
          <span className="ms-auto flex h-10 items-center">{crew(playedAt(started === undefined ? 0 : t))}</span>
        </div>
      </Section>
      <Section title="AgentInvite (an app that starts no agents: an outlined cloud where they would be, whose menu says what one is and asks for one in a new chat about the gadget)">
        <div className="flex h-10 w-full items-center justify-end"><AgentInvite onAsk={() => say('asked for an agent')} /></div>
      </Section>
      {STATES.map(({ title, agents }) => (
        <Section key={title} title={`AgentCrew: ${title.charAt(0).toLowerCase()}${title.slice(1)}`}>
          {crew(agents)}
        </Section>
      ))}
      <Section title="AgentCrewRow (one agent in the menu: its mark, its name over how it stands, and at work the steps it took, then what it is doing now)">
        <DropdownMenu label="Every way one stands" caret keepTrigger>
          {[WAITING, DRAFTING, REFINING, FAILED, DRAFTER, LEARNER].map(({ key, ...agent }, index) => (
            <AgentCrewRow key={`${key}:${index}`} {...agent} onSelect={() => say(`opened ${agent.name}`)} />
          ))}
        </DropdownMenu>
      </Section>
      <p role="status" className="text-sm text-kumo-subtle">{report}</p>
    </>
  )
}
