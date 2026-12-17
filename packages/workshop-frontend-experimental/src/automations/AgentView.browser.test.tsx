/* eslint-disable react/react-in-jsx-scope */
// An agent's page, in Chromium: its runs under the stretch of time they started in, as chats are,
// narrowed to those that failed, and read more of as the end comes into sight; and its edit
// dialog, which turns all it can be given on at once, and deletes it once asked again.

import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { page, userEvent } from 'vitest/browser'
import { EditAgentDialog } from '@/blocks/EditAgentDialog'
import { AgentView, type RunSearch } from './AgentPane'
import type { Agent, AgentRun } from './agents'
import '@/styles.css'

let container: HTMLDivElement
let root: Root

beforeEach(async () => {
  await page.viewport(1024, 900)
  container = document.body.appendChild(document.createElement('div'))
  root = createRoot(container)
})

afterEach(() => {
  root.unmount()
  container.remove()
})

const NOW = new Date(2026, 11, 12, 15, 0)
const run = (chatId: number, hoursBack: number, status: AgentRun['status'] = 'done'): AgentRun => {
  const at = new Date(NOW.getTime() - hoursBack * 60 * 60 * 1000)
  return { chatId, title: `Digest ${chatId}`, started: at, lastActive: at, status }
}
// Today, from 2pm back, one an hour; then two yesterday, one of which failed.
const RUNS = [...Array.from({ length: 13 }, (_, index) => run(100 - index, 1 + index)), run(50, 20, 'failed'), run(49, 22)].filter(({ started }) => started.getDate() === 12 || started.getDate() === 11)
const AGENT: Agent = { key: '7', setUp: true, spawnerId: 7, name: 'Digest', model: 'Claude', gadgets: [{ id: 3, title: 'Inbox', bindingName: 'DIGEST' }], runs: RUNS, waiting: 0, running: 0, failed: false }

const rows = () => [...container.querySelectorAll('section[aria-label="Runs"] a, section[aria-label="Runs"] [role="link"]')].length
const headings = () => [...container.querySelectorAll('section[aria-label="Runs"] section > h2')].map((heading) => heading.textContent)

it('lists runs under the stretch of time they started in, every group open and ten at first, and narrows them to those that failed', async () => {
  root.render(<AgentView state={{ status: 'ready', agent: AGENT, all: true }} now={NOW.getTime()} onOpenRun={() => {}} onOpenGadget={() => {}} runHref={() => '#'} />)
  await vi.waitFor(() => expect(headings()).toEqual(['Today', 'Yesterday']))
  const today = RUNS.filter(({ started }) => started.getDate() === 12).length
  expect(rows()).toBe(10 + RUNS.length - today)
  await userEvent.click(page.getByRole('button', { name: `Show ${today - 10} more` }))
  await vi.waitFor(() => expect(rows()).toBe(RUNS.length))
  await userEvent.click(page.getByRole('button', { name: 'Filter' }))
  await userEvent.click(page.getByRole('menuitemcheckbox', { name: 'Failed' }))
  await vi.waitFor(() => expect(rows()).toBe(1))
  expect(headings()).toEqual(['Yesterday'])
})

it('reads earlier runs once as the end comes into sight, not again while it stays there, and on asking', async () => {
  const onMore = vi.fn<() => void>()
  const view = (reading: boolean, runs: AgentRun[]) => (
    <AgentView state={{ status: 'ready', agent: { ...AGENT, runs }, all: false, more: { reading, onMore } }} now={NOW.getTime()} onOpenRun={() => {}} onOpenGadget={() => {}} />
  )
  root.render(view(false, RUNS.slice(0, 3)))
  await vi.waitFor(() => expect(onMore).toHaveBeenCalledOnce())
  root.render(view(true, RUNS.slice(0, 3)))
  await expect.element(page.getByText('Loading earlier runs…')).toBeVisible()
  // Read, and the end is still in sight, as it is while every other day is a line.
  root.render(view(false, RUNS.slice(0, 6)))
  await expect.element(page.getByRole('button', { name: 'Earlier runs' })).toBeVisible()
  await new Promise((resolve) => setTimeout(resolve, 200))
  expect(onMore).toHaveBeenCalledOnce()
  await userEvent.click(page.getByRole('button', { name: 'Earlier runs' }))
  expect(onMore).toHaveBeenCalledTimes(2)
})

it('shows a busy day fifty runs more at a time', async () => {
  const day = Array.from({ length: 120 }, (_, index) => run(1000 - index, index / 60))
  root.render(<AgentView state={{ status: 'ready', agent: { ...AGENT, runs: day }, all: true }} now={NOW.getTime()} onOpenRun={() => {}} onOpenGadget={() => {}} runHref={() => '#'} />)
  await vi.waitFor(() => expect(rows()).toBe(10))
  await userEvent.click(page.getByRole('button', { name: 'Show 50 more' }))
  await vi.waitFor(() => expect(rows()).toBe(60))
  await userEvent.click(page.getByRole('button', { name: 'Show 50 more' }))
  await vi.waitFor(() => expect(rows()).toBe(110))
  await userEvent.click(page.getByRole('button', { name: 'Show 10 more' }))
  await vi.waitFor(() => expect(rows()).toBe(120))
})

it('searches its runs: what the server finds while a search is typed, and all of them again once it is cleared', async () => {
  const onChange = vi.fn<(query: string) => void>()
  // One waits on the user, listed above the history, and found by a search all the same.
  const waiting = run(101, 0.5, 'waiting')
  const agent = { ...AGENT, runs: [waiting, ...RUNS], waiting: 1 }
  const view = (value: string, found: RunSearch['found']) => (
    <AgentView search={{ value, onChange, found }} state={{ status: 'ready', agent, all: true }} now={NOW.getTime()} onOpenRun={() => {}} onOpenGadget={() => {}} runHref={() => '#'} />
  )
  root.render(view('', { status: 'loading' }))
  await vi.waitFor(() => expect(rows()).toBe(12))
  await userEvent.click(page.getByLabelText('Search runs'))
  await userEvent.keyboard('d')
  expect(onChange).toHaveBeenLastCalledWith('d')
  root.render(view('digest 50', { status: 'loading' }))
  await expect.element(page.getByText('Searching runs…')).toBeInTheDocument()
  root.render(view('digest 50', { status: 'ready', runs: [run(50, 20, 'failed')] }))
  await vi.waitFor(() => expect(rows()).toBe(1))
  expect(headings()).toEqual(['Yesterday'])
  root.render(view('digest 101', { status: 'ready', runs: [waiting] }))
  await vi.waitFor(() => expect(rows()).toBe(1))
  root.render(view('invoice', { status: 'ready', runs: [] }))
  await userEvent.click(page.getByRole('button', { name: /show all/i }))
  expect(onChange).toHaveBeenLastCalledWith('')
})

it('turns all of what the agent can be given on at once, and off again', async () => {
  const env = [
    { target: 1, targetTitle: 'Inbox', name: 'GADGET', enabled: true },
    { target: 2, targetTitle: 'Gmail', name: 'GOOGLE', enabled: false },
    { target: 3, targetTitle: 'Photos', name: 'GOOGLE_2', enabled: false },
  ]
  root.render(<EditAgentDialog open onOpenChange={() => {}} initialName="Digest" initialModelId={null} models={[]} initialEnv={env} validateEnv={() => undefined} onSave={() => Promise.resolve()} />)
  const switches = () => [...document.querySelectorAll<HTMLElement>('[role="switch"]')].map((item) => item.getAttribute('aria-checked'))
  await vi.waitFor(() => expect(switches()).toEqual(['true', 'false', 'false']))
  await userEvent.click(page.getByRole('button', { name: 'Turn all on' }))
  await vi.waitFor(() => expect(switches()).toEqual(['true', 'true', 'true']))
  await userEvent.click(page.getByRole('button', { name: 'Turn all off' }))
  await vi.waitFor(() => expect(switches()).toEqual(['false', 'false', 'false']))
})

it('deletes the agent from its edit dialog only once asked again, and closes', async () => {
  const onDelete = vi.fn<() => Promise<void>>(() => Promise.resolve())
  const onOpenChange = vi.fn<(open: boolean) => void>()
  root.render(<EditAgentDialog open onOpenChange={onOpenChange} initialName="Digest" initialModelId={null} models={[]} initialEnv={[]} validateEnv={() => undefined} onSave={() => Promise.resolve()} onDelete={onDelete} />)
  await userEvent.click(page.getByRole('button', { name: 'Delete agent' }))
  await expect.element(page.getByText('Delete “Digest”?')).toBeVisible()
  expect(onDelete).not.toHaveBeenCalled()
  await userEvent.click(page.getByRole('menuitem', { name: 'Delete' }))
  await vi.waitFor(() => expect(onDelete).toHaveBeenCalledOnce())
  await vi.waitFor(() => expect(onOpenChange).toHaveBeenCalledWith(false))
})
