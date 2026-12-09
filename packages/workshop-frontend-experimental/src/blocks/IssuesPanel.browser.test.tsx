/* eslint-disable react/react-in-jsx-scope */
// The Issues panel's focus, in Chromium: it starts on Report, and goes back to the menu that
// opened it once it closes, as the user's own menu opens it.

import { act, useState } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { Settings01Icon } from '@/components/icons'
import { DropdownMenu } from '@gadgets/ui'
import { IssuesPanel, type IssuesPanelIssues } from './IssuesPanel'
import '@/styles.css'

let container: HTMLDivElement
let root: Root

beforeEach(() => {
  container = document.body.appendChild(document.createElement('div'))
  root = createRoot(container)
})

afterEach(() => {
  act(() => root.unmount())
  container.remove()
})

const REPORTS = [{ id: 'r1', text: 'The chart is blank', status: 'answered' as const, filedAt: new Date(), unseen: true }]

// A menu whose Issues opens the panel, as the sidebar's account menu does.
const Harness = () => {
  const [open, setOpen] = useState(false)
  return (
    <>
      <DropdownMenu icon={Settings01Icon} aria-label="Account" keepTrigger>
        <DropdownMenu.Item onSelect={() => setOpen(true)}>Issues</DropdownMenu.Item>
      </DropdownMenu>
      <IssuesPanel open={open} onOpenChange={setOpen} about="Plans" onReport={() => setOpen(false)}
        issues={{ state: 'listed', reports: REPORTS }}
        issueHref={(id) => `#${id}`} onOpenIssue={() => setOpen(false)} allHref="#all" onOpenAll={() => setOpen(false)} />
    </>
  )
}

const trigger = () => container.querySelector<HTMLButtonElement>('button[aria-label="Account"]')!
const dialog = () => document.querySelector<HTMLElement>('[role="dialog"]')
const buttonNamed = (name: string) => [...dialog()!.querySelectorAll<HTMLButtonElement>('button')].find((button) => (button.getAttribute('aria-label') ?? button.textContent) === name)

const openFromMenu = async () => {
  await act(async () => root.render(<Harness />))
  trigger().focus()
  await act(async () => trigger().click())
  const item = await vi.waitFor(() => {
    const found = [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')].find((candidate) => candidate.textContent === 'Issues')
    if (found === undefined) throw new Error('no Issues item')
    return found
  })
  await act(async () => item.click())
}

it('starts on Report, which names the workspace', async () => {
  await openFromMenu()
  await vi.waitFor(() => expect(document.activeElement).toBe(buttonNamed('Report an issue with Plans')))
})

it('gives the menu’s trigger focus once it closes', async () => {
  await openFromMenu()
  await vi.waitFor(() => expect(document.activeElement).toBe(buttonNamed('Report an issue with Plans')))

  await act(async () => buttonNamed('Close')!.click())

  await vi.waitFor(() => expect(dialog()).toBeNull())
  await vi.waitFor(() => expect(document.activeElement).toBe(trigger()))
})

// A panel whose list failed, and whose Try again reads it again.
const Retrying = ({ answer }: { answer: 'listed' | 'failed' }) => {
  const [issues, setIssues] = useState<IssuesPanelIssues>({ state: 'failed', problem: 'Couldn’t load your issue reports.', onRetry: () => {} })
  const retry = () => {
    setIssues({ state: 'loading' })
    setTimeout(() => setIssues(answer === 'listed'
      ? { state: 'listed', reports: REPORTS }
      : { state: 'failed', problem: 'Still couldn’t.', onRetry: retry }), 50)
  }
  return (
    <IssuesPanel open onOpenChange={() => {}} about="Plans" onReport={() => {}}
      issues={issues.state === 'failed' ? { ...issues, onRetry: retry } : issues}
      issueHref={(id) => `#${id}`} onOpenIssue={() => {}} allHref="#all" onOpenAll={() => {}} />
  )
}

it.each([
  ['the first report, once listed', 'listed' as const, () => document.querySelector('[role="dialog"] section a')],
  ['Try again, when it fails once more', 'failed' as const, () => buttonNamed('Try again')],
])('moves focus from Try again to %s', async (_to, answer, target) => {
  await act(async () => root.render(<Retrying answer={answer} />))
  const tryAgain = await vi.waitFor(() => {
    const found = buttonNamed('Try again')
    if (!found) throw new Error('no Try again')
    return found
  })
  tryAgain.focus()
  await act(async () => tryAgain.click())
  await vi.waitFor(() => expect(document.activeElement).toBe(target()))
})
