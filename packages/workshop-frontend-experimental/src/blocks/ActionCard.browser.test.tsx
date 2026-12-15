/* eslint-disable react/react-in-jsx-scope */
// ActionCard & ResourceCard behavior in real Chromium: expand/compact toggle, independent Exact
// request disclosure, restricted forced-open verbatim fields, render-time icon gate, and sidebar
// preview tile click.

import { useState } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { ActionCard } from './ActionCard'
import type { ResourceCardData } from './ResourceCard'
import '@/styles.css'

let container: HTMLDivElement
let root: Root

beforeEach(() => {
  container = document.body.appendChild(document.createElement('div'))
  root = createRoot(container)
})

afterEach(() => {
  root.unmount()
  container.remove()
})

const VALID_ICON = "data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 16 16'%3E%3Crect width='16' height='16' fill='%2363BA3C'/%3E%3C/svg%3E"

const SAMPLE_CARD: ResourceCardData = {
  iconUrl: VALID_ICON,
  key: 'GADGETS-104',
  status: { label: 'In progress', tone: 'info' },
  title: 'Export board as PDF',
  body: 'Adds PDF export to the gadget menu.',
  attributes: [
    {
      label: 'State',
      before: { kind: 'badge', label: 'To do', tone: 'neutral' },
      value: { kind: 'badge', label: 'In progress', tone: 'info' },
    },
    { label: 'Labels', value: { kind: 'tags', items: ['gk-request', 'gk-external'] } },
  ],
}

const SAMPLE_FIELDS = [
  { label: 'Issue ID', kind: 'inline' as const, value: '99812' },
  { label: 'New state', kind: 'inline' as const, value: 'In progress' },
]

const StatefulCard = ({ initialCardOpen = false, restricted = false, card = SAMPLE_CARD }: {
  initialCardOpen?: boolean
  restricted?: boolean
  card?: ResourceCardData
}) => {
  const [open, setOpen] = useState(false)
  const [cardOpen, setCardOpen] = useState(initialCardOpen)
  return (
    <ActionCard
      title="Move GADGETS-104 to In progress"
      description="Change the state of **GADGETS-104**."
      fields={SAMPLE_FIELDS}
      card={card}
      cardOpen={cardOpen}
      onCardToggle={() => setCardOpen((was) => !was)}
      open={open}
      onToggle={() => setOpen((was) => !was)}
      state="pending"
      restricted={restricted}
      onApprove={() => {}}
      onDeny={() => {}}
    />
  )
}

it('toggles compact and expanded item cards independently from Exact request', async () => {
  root.render(<StatefulCard initialCardOpen={false} />)

  const compact = await vi.waitUntil(() => container.querySelector<HTMLButtonElement>('button[aria-expanded="false"]'))
  expect(compact.textContent).toContain('Export board as PDF')
  expect(compact.textContent).toContain('In progress')
  // Full attributes and audit ID are hidden while compact and Exact request is shut.
  expect(container.textContent).not.toContain('gk-request')
  expect(container.textContent).not.toContain('99812')

  // Expand the item card — attributes and diff appear, Exact request remains shut.
  compact.click()
  await vi.waitUntil(() => container.textContent?.includes('gk-request'))
  expect(container.textContent).toContain('To do')
  expect(container.textContent).not.toContain('99812')

  // Open Exact request — literal audit ID becomes visible and wires into Approve's aria-describedby.
  const exactToggle = [...container.querySelectorAll('button')].find((b) => b.textContent?.includes('Exact request'))
  expect(exactToggle).toBeDefined()
  exactToggle!.click()
  await vi.waitUntil(() => container.textContent?.includes('99812'))

  const approve = [...container.querySelectorAll('button')].find((b) => b.textContent === 'Approve')
  const describedBy = approve?.getAttribute('aria-describedby') ?? ''
  expect(describedBy).toContain('-request')
})

it('keeps full uncapped verbatim fields visible and uncollapsible in restricted mode', async () => {
  root.render(<StatefulCard initialCardOpen={false} restricted />)

  await vi.waitUntil(() => container.textContent?.includes('99812'))
  expect(container.textContent).toContain('This workspace has read sensitive data')
  expect([...container.querySelectorAll('button')].some((b) => b.textContent?.includes('Exact request'))).toBe(false)
})

it('blocks non-data-image URLs at render time and renders valid inline SVG data images in <img>', async () => {
  root.render(
    <StatefulCard
      initialCardOpen={true}
      card={{ ...SAMPLE_CARD, iconUrl: 'https://tracker.example/pixel.svg' }}
    />,
  )
  await vi.waitUntil(() => container.textContent?.includes('Export board as PDF'))
  expect(container.querySelector('img')).toBeNull()

  root.render(<StatefulCard initialCardOpen={true} card={SAMPLE_CARD} />)
  const img = await vi.waitUntil(() => container.querySelector('img'))
  expect(img.src).toBe(VALID_ICON)
})

it('opens the sidebar preview when clicking the Tier 3 sidebar tile', async () => {
  const onOpen = vi.fn<() => void>()
  root.render(
    <ActionCard
      title="Edit Google Doc"
      description="Replace text in tab **Goals**."
      fields={[{ label: 'Text', kind: 'text', value: 'Bring resource cards to chat.' }]}
      sidebarPreview={{ headline: 'Replace text in tab Goals', detail: 'Gadgets Q1 plan', onOpen }}
      open={false}
      onToggle={() => {}}
      state="queued"
    />,
  )
  const tile = await vi.waitUntil(() => [...container.querySelectorAll('button')].find((b) => b.textContent?.includes('Replace text in tab Goals')))
  tile.click()
  expect(onOpen).toHaveBeenCalledOnce()
})
