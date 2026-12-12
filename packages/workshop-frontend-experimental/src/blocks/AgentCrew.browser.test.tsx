/* eslint-disable react/react-in-jsx-scope */
// A gadget's agents in its header, in Chromium: the clouds come and go, the words are drawn in and
// tucked away by their real widths, and the menu is a real one, opened by a click.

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

const DRAFTER: CrewAgent = { key: 'drafter', name: 'Drafter', state: 'resting', detail: 'Ran 4 min ago' }
const REFINE: CrewAgent = { key: 'refine', name: 'Refine', state: 'resting', detail: 'Ran 2 hours ago' }
const LEARNER: CrewAgent = { key: 'learner', name: 'Learner', state: 'resting', detail: 'Hasn’t run yet' }
const DRAFTING: CrewAgent = { ...DRAFTER, state: 'working', detail: 'Reply to Sam', words: 'Reading the thread', steps: [{ key: 'a', label: 'Read the email' }] }
const WAITING: CrewAgent = { ...LEARNER, state: 'waiting', detail: 'Waiting on you · Learn from edits' }
const FAILED: CrewAgent = { ...REFINE, state: 'failed', detail: 'Failed 20 min ago' }

const render = (agents: CrewAgent[], onOpenAgent = vi.fn<(key: string) => void>()) => {
  root.render(<AgentCrew agents={agents} onOpenAgent={onOpenAgent} />)
  return onOpenAgent
}
const trigger = () => container.querySelector<HTMLButtonElement>('button')!
const clouds = () => trigger().querySelectorAll('svg').length
// What the header says beside the clouds, while there is room drawn out for it.
const said = () => {
  const words = trigger().querySelector<HTMLElement>('.grid > span')!
  return words.getBoundingClientRect().width > 1 ? words.textContent : ''
}
const items = () => [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')].map((item) => item.innerText.split('\n'))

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

it('opens a menu of the agents on a click, what wants the user first and those at rest apart, and goes to the one chosen', async () => {
  const onOpenAgent = render([DRAFTER, DRAFTING, REFINE, FAILED, WAITING].map((agent, index) => ({ ...agent, key: `${agent.key}${index}` })))
  await vi.waitFor(() => expect(clouds()).toBe(3))
  // Pointing at the clouds opens nothing.
  await userEvent.hover(trigger())
  await new Promise((resolve) => setTimeout(resolve, 300))
  expect(items()).toEqual([])

  await userEvent.click(trigger())
  await vi.waitFor(() => expect(items()).toEqual([
    ['Learner', 'Waiting on you · Learn from edits'],
    ['Drafter', 'Reply to Sam', 'Read the email', 'Reading the thread'],
    ['Refine', 'Failed 20 min ago'],
    ['Drafter', 'Ran 4 min ago'],
    ['Refine', 'Ran 2 hours ago'],
  ]))
  // One rule, between those with something to say and those at rest.
  const menu = document.querySelector('[role="menu"]')!
  expect([...menu.querySelectorAll('[role="menuitem"], [role="separator"]')].map((part) => part.getAttribute('role'))).toEqual(['menuitem', 'menuitem', 'menuitem', 'separator', 'menuitem', 'menuitem'])
  await userEvent.click(document.querySelectorAll<HTMLElement>('[role="menuitem"]')[1])
  expect(onOpenAgent).toHaveBeenCalledExactlyOnceWith('drafter1')
  await vi.waitFor(() => expect(items()).toEqual([]))
})

it('is three clouds and a menu that scrolls for a gadget that starts twenty', async () => {
  render(Array.from({ length: 20 }, (_, index): CrewAgent => ({ ...(index % 4 === 0 ? DRAFTING : DRAFTER), key: `agent-${index}`, name: `Agent ${index}` })))
  await vi.waitFor(() => expect(clouds()).toBe(3))
  expect(trigger().textContent).toContain('+2')
  expect(trigger().getAttribute('aria-label')).toBe('Agent 0 · Reading the thread. Agents: 5 working')
  expect(trigger().getBoundingClientRect().width).toBeLessThan(320)
  await userEvent.click(trigger())
  await vi.waitFor(() => expect(items()).toHaveLength(20))
  const list = document.querySelector<HTMLElement>('.dropdown-menu-items')!
  expect(list.scrollHeight).toBeGreaterThan(list.clientHeight)
  expect(list.getBoundingClientRect().bottom).toBeLessThanOrEqual(window.innerHeight)
  // No row is wider than the menu: none scrolls sideways.
  expect(list.scrollWidth).toBe(list.clientWidth)
})
