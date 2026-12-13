/* eslint-disable react/react-in-jsx-scope */
// A gadget's agents in its header, in Chromium: the clouds come and go, the words are drawn in and
// tucked away by their real widths, and a click goes to the agent, or offers them where there are several.

import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { page, userEvent } from 'vitest/browser'
import { AgentCrew, type CrewAgent } from './AgentCrew'
import '@/styles.css'

let container: HTMLDivElement
let root: Root

beforeEach(async () => {
  await page.viewport(1024, 720)
  container = document.body.appendChild(document.createElement('div'))
  container.className = 'flex justify-end p-4'
  root = createRoot(container)
})

afterEach(() => {
  root.unmount()
  container.remove()
})

const DRAFTER: CrewAgent = { key: 'drafter', name: 'Drafter', state: 'resting' }
const REFINE: CrewAgent = { key: 'refine', name: 'Refine', state: 'resting' }
const LEARNER: CrewAgent = { key: 'learner', name: 'Learner', state: 'resting' }
const DRAFTING: CrewAgent = { ...DRAFTER, state: 'working', words: 'Reading the thread' }
const WAITING: CrewAgent = { ...LEARNER, state: 'waiting' }
const FAILED: CrewAgent = { ...REFINE, state: 'failed' }

const render = (agents: CrewAgent[], onOpen = vi.fn<(key: string) => void>()) => {
  root.render(<AgentCrew agents={agents} onOpen={onOpen} />)
  return onOpen
}
const trigger = () => container.querySelector<HTMLButtonElement>('button')!
const clouds = () => trigger().querySelectorAll('svg').length
// What the header says beside the clouds, while there is room drawn out for it.
const said = () => {
  const words = trigger().querySelector<HTMLElement>('.grid > span')!
  return words.getBoundingClientRect().width > 1 ? words.textContent : ''
}

it('is one cloud at rest while none has anything to say, called by who they are', async () => {
  render([DRAFTER, REFINE, LEARNER])
  await vi.waitFor(() => expect(clouds()).toBe(1))
  expect(trigger().getAttribute('aria-label')).toBe('Agents: Drafter, Refine, and Learner, none at work')
  expect(said()).toBe('')
})

it('names the one that starts and says what it is doing, for a moment, then is the cloud alone', async () => {
  render([DRAFTER, REFINE, LEARNER])
  await vi.waitFor(() => expect(clouds()).toBe(1))
  render([DRAFTING, REFINE, LEARNER])
  await vi.waitFor(() => expect(said()).toBe('Drafter·Reading the thread'))
  expect([clouds(), trigger().getAttribute('aria-label')]).toEqual([1, 'Drafter · Reading the thread. Agents: Drafter is working'])
  // What it does next is said in the same place.
  render([{ ...DRAFTING, words: 'Typing' }, REFINE, LEARNER])
  await vi.waitFor(() => expect(said()).toBe('Drafter·Typing'))
  await vi.waitFor(() => expect(said()).toBe(''), { timeout: 6000 })
  expect(clouds()).toBe(1)
})

it('has a cloud for each with something to say, and keeps one for a moment after it is done', async () => {
  render([DRAFTING, FAILED, WAITING])
  await vi.waitFor(() => expect(clouds()).toBe(3))
  expect(trigger().getAttribute('aria-label')).toBe('Needs you. Agents: Drafter is working, Refine failed, and Learner is waiting on you')
  expect([...trigger().querySelectorAll('.rounded-full')].map((dot) => (dot.className.includes('bg-kumo-danger') ? 'failed' : 'waiting'))).toEqual(['failed', 'waiting'])

  // The Drafter is done: its cloud stays to smile, then goes, as the others stay.
  render([DRAFTER, FAILED, WAITING])
  expect(clouds()).toBe(3)
  await vi.waitFor(() => expect(clouds()).toBe(2), { timeout: 4000 })
})

it('says a run waits on the user for as long as it does, over who started', async () => {
  render([DRAFTING, REFINE, WAITING])
  await vi.waitFor(() => expect(said()).toBe('Needs you'))
  // Past the moment a start is named for.
  await new Promise((resolve) => setTimeout(resolve, 4500))
  expect(said()).toBe('Needs you')
  render([DRAFTING, REFINE, LEARNER])
  await vi.waitFor(() => expect(said()).toBe(''), { timeout: 6000 })
})

it('counts those beyond three clouds, in the header and in what it is called', async () => {
  render([DRAFTING, FAILED, WAITING, { ...DRAFTING, key: 'triage', name: 'Triage' }, { ...DRAFTING, key: 'digest', name: 'Digest' }])
  await vi.waitFor(() => expect(clouds()).toBe(3))
  expect(trigger().textContent).toContain('+2')
  expect(trigger().getAttribute('aria-label')).toBe('Needs you. Agents: 1 waiting on you, 3 working, and 1 failed')
})

it('goes to its one agent on a click', async () => {
  const onOpen = vi.fn<(key: string) => void>()
  render([DRAFTER], onOpen)
  await vi.waitFor(() => expect(clouds()).toBe(1))
  await userEvent.click(trigger())
  expect(onOpen).toHaveBeenCalledWith('drafter')
  expect(document.querySelector('[role="menu"]')).toBeNull()
})

it('offers several to choose from, what wants the user first, each saying how it stands', async () => {
  const onOpen = vi.fn<(key: string) => void>()
  render([{ ...DRAFTER, detail: 'Ran 2h ago' }, { ...REFINE, state: 'failed', detail: 'Failed 5m ago' }, { ...LEARNER, state: 'waiting', detail: 'Waiting on you' }, { key: 'scout', name: 'Scout', state: 'working', words: 'Reading the thread', detail: 'Reply to Sam' }], onOpen)
  await vi.waitFor(() => expect(clouds()).toBe(3))
  await userEvent.hover(trigger())
  await new Promise((resolve) => setTimeout(resolve, 300))
  expect(document.querySelector('[role="menu"]')).toBeNull()
  await userEvent.click(trigger())
  await vi.waitFor(() => expect(document.querySelectorAll('[role="menuitem"]').length).toBe(4))
  const items = [...document.querySelectorAll('[role="menuitem"]')].map((item) => item.textContent)
  expect(items).toEqual(['LearnerWaiting on you', 'ScoutReading the thread', 'RefineFailed 5m ago', 'DrafterRan 2h ago'])
  await userEvent.click(page.getByRole('menuitem', { name: /Scout/ }))
  expect(onOpen).toHaveBeenCalledWith('scout')
})

it('is three clouds and a count for a gadget that starts twenty, and stays narrow', async () => {
  render(Array.from({ length: 20 }, (_, index): CrewAgent => ({ ...(index % 4 === 0 ? DRAFTING : DRAFTER), key: `agent-${index}`, name: `Agent ${index}` })))
  await vi.waitFor(() => expect(clouds()).toBe(3))
  expect(trigger().textContent).toContain('+2')
  expect(trigger().getAttribute('aria-label')).toBe('Agent 0 · Reading the thread. Agents: 5 working')
  expect(trigger().getBoundingClientRect().width).toBeLessThan(320)
})
