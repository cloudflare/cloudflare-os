/* eslint-disable react/react-in-jsx-scope */
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, expect, it } from 'vitest'
import { page, userEvent } from 'vitest/browser'
import { PendingChangesTray } from './PendingChangesTray'
import type { PendingChange, PendingChangeGroup } from './pendingChangeGroups'
import '../../styles.css'

const APPEND = { tag: 'append', label: 'Append a slide' }

// A request whose JSON field runs well past any height the composer stack can give the tray:
// the case the layout has to survive without putting a decision out of reach.
const BIG_JSON = JSON.stringify(
  { summary: 'Road trip planning', attendees: Array.from({ length: 40 }, (_, i) => `person${i}@example.com`) },
  null, 2)

function request(
  id: number,
  title: string,
  fields: unknown[] = [],
  over: { origin?: PendingChange['origin'], autoApprovable?: boolean } = {},
): PendingChange {
  return {
    id,
    gatekeeperId: 1,
    resourceTitle: 'Road trip 2026',
    createdAt: new Date(Date.now() - 60_000),
    state: 'pending',
    type: 'action',
    origin: over.origin ?? 'open-chat',
    description: {
      title,
      description: 'Adds a slide titled "Day three" after the itinerary.',
      implementsRevert: false,
      autoApprovable: over.autoApprovable === true,
      actionKind: APPEND,
      fields,
    },
  } as PendingChange
}

function group(entries: PendingChange[], gatekeeperId: number, title: string): PendingChangeGroup {
  return { gatekeeperId, title, entries, hasCreation: false }
}

/** Runs a browser interaction inside act(), so React has committed before the next assertion. */
const input = (action: () => Promise<unknown>) => act(async () => { await action() })

let host: HTMLDivElement | undefined, root: Root | undefined
let previousViewport: { width: number, height: number } | undefined
afterEach(async () => {
  await act(async () => root?.unmount())
  host?.remove()
  if (previousViewport) {
    await page.viewport(previousViewport.width, previousViewport.height)
    previousViewport = undefined
  }
})

async function render({
  groups,
  restricted = false,
  autoApproved = false,
  maxHeight = '520px',
  width = 720,
  previewed = false,
}: {
  groups: PendingChangeGroup[]
  restricted?: boolean
  autoApproved?: boolean
  maxHeight?: string
  /** The chat pane's width; 280px is the narrowest GadgetEditor supports. */
  width?: number
  /** Whether every connection offers a preview. */
  previewed?: boolean
}) {
  host = document.body.appendChild(document.createElement('div'))
  // The width the composer gives it, and a height that forces the tray to scroll rather than
  // grow -- which is the whole point of the layout.
  host.style.width = `${width}px`
  host.style.maxHeight = maxHeight
  root = createRoot(host)
  await act(async () => root!.render(
    <PendingChangesTray
      groups={groups}
      rules={{ isEnabled: () => autoApproved, restricted }}
      vendorIdByGatekeeper={new Map()}
      vendorBranding={new Map()}
      actions={{
        processing: new Set<number>(),
        onApprove: () => {},
        onReject: () => {},
        onAlwaysApprove: () => {},
        onManageRules: () => {},
        canApprove: () => true,
        onRetry: () => {},
      }}
      previewFor={previewed ? group => ({ title: group.title, onOpen: () => {} }) : undefined}
    />,
  ))
}

it('keeps a decision reachable however tall the request is', async () => {
  const fields = [{ label: 'Event', kind: 'json', value: BIG_JSON }]
  await render({ groups: [group([
    request(1, 'Change Road trip 2026 and the theme', fields),
    request(2, 'Append a slide to Road trip 2026', fields),
  ], 1, 'Road trip 2026')] })

  await input(() => userEvent.click(host!.querySelector('button[aria-expanded="false"]')!))

  const tray = host!.firstElementChild!.getBoundingClientRect()
  const approve = [...host!.querySelectorAll('button')].filter(b => b.textContent === 'Approve')
  expect(approve.length).toBe(2)

  // The first request's controls sit inside the tray's own box, not below it: the card puts them
  // in its header, so the body can be as tall as the gatekeeper made it.
  const first = approve[0].getBoundingClientRect()
  expect(first.top).toBeGreaterThanOrEqual(tray.top)
  expect(first.bottom).toBeLessThanOrEqual(tray.bottom + 1)

  // And the group scrolls its own content rather than pushing the composer off screen.
  const body = host!.querySelector('[class*="max-h-[min(18rem"]')!
  expect(body.scrollHeight).toBeGreaterThan(body.clientHeight)
  expect(tray.height).toBeLessThanOrEqual(520)
})

it('leaves the composer room on a short window', async () => {
  // The tray sits in the composer's unshrinkable section, inside a pane that hides its overflow:
  // a list tall enough to fill a short window pushes the composer past the bottom edge, where
  // scrolling the tray cannot bring it back. Enough collapsed groups to overflow any cap, and
  // the restricted notice above them, which wraps at this width.
  previousViewport = { width: window.innerWidth, height: window.innerHeight }
  await page.viewport(900, 500)
  await render({
    groups: Array.from({ length: 12 }, (_, i) =>
      group([request(i + 1, `Append a slide ${i + 1}`)], i + 1, `Resource ${i + 1}`)),
    maxHeight: 'none',
    restricted: true,
  })

  const tray = host!.firstElementChild!
  const scroller = tray.lastElementChild!
  expect(scroller.scrollHeight).toBeGreaterThan(scroller.clientHeight)
  // Half the window is the generous reading of "room for the composer and some transcript"; the
  // cap itself is tighter. A fixed rem cap fails this outright at this height.
  expect(tray.getBoundingClientRect().height).toBeLessThanOrEqual(250)
})

it('keeps a request in reach however many notices stand above it', async () => {
  // The narrowest supported chat pane is 280px (GadgetEditor), where every notice wraps to
  // several lines. Two can stand at once, and together they were enough to leave the request
  // list no height at all -- a tray whose whole point is below its own clipped edge.
  previousViewport = { width: window.innerWidth, height: window.innerHeight }
  await page.viewport(900, 500)
  const pressured = Array.from({ length: 40 }, (_, i) => request(i + 1, `Append a slide ${i + 1}`))
  await render({
    groups: [
      group(pressured, 1, 'Road trip 2026'),
      group([request(41, 'Create an event')], 2, 'Team calendar'),
    ],
    maxHeight: 'none',
    restricted: true,
    width: 280,
  })

  const tray = host!.firstElementChild!
  const list = tray.lastElementChild!
  expect(list.getBoundingClientRect().height).toBeGreaterThanOrEqual(80)
  // And it is inside the tray, not below the edge the tray clips at.
  expect(list.getBoundingClientRect().bottom)
    .toBeLessThanOrEqual(tray.getBoundingClientRect().bottom + 1)

  // Which means the other connection's own row is reachable by scrolling the list.
  const rows = [...host!.querySelectorAll('button[aria-expanded]')]
  expect(rows.some(row => (row.textContent ?? '').includes('Team calendar'))).toBe(true)
})

it('keeps the connection name readable when its badges fill the row', async () => {
  // The badges are non-wrapping siblings of the title, so at the narrowest chat pane they took
  // the whole row and left the name nothing. The name is what says which service is waiting;
  // both badges are repeated inside the group.
  previousViewport = { width: window.innerWidth, height: window.innerHeight }
  await page.viewport(900, 700)
  await render({
    groups: [group([
      request(1, 'Append a slide', [], { origin: 'elsewhere', autoApprovable: true }),
      request(2, 'Append another slide', [], { origin: 'elsewhere', autoApprovable: true }),
    ], 1, 'Road trip 2026')],
    width: 280,
    autoApproved: true,
  })

  const title = [...host!.querySelectorAll('span')]
    .find(span => span.textContent === 'Road trip 2026')!
  expect(title.getBoundingClientRect().width).toBeGreaterThanOrEqual(56)
  // The badges are there, just giving way: they are what shrinks, not the name.
  expect(host!.textContent).toContain('Asked elsewhere')
})

it('keeps the connection name readable beside its preview link', async () => {
  // The link does not shrink, and at the narrowest chat pane the badges had room for no more than
  // their icons, which ran out of the row's button and under the link. They leave the row there.
  previousViewport = { width: window.innerWidth, height: window.innerHeight }
  await page.viewport(900, 700)
  await render({
    groups: [group([
      request(1, 'Append a slide', [], { origin: 'elsewhere', autoApprovable: true }),
      request(2, 'Append another slide', [], { origin: 'elsewhere', autoApprovable: true }),
    ], 1, 'Road trip 2026')],
    width: 280,
    previewed: true,
  })

  const title = [...host!.querySelectorAll('span')]
    .find(span => span.textContent === 'Road trip 2026')!
  expect(title.getBoundingClientRect().width).toBeGreaterThanOrEqual(56)

  const link = [...host!.querySelectorAll('button')].find(b => b.textContent === 'Preview')!
  const row = host!.querySelector('button[aria-expanded]')!
  // Whole, inside the tray, and clear of the row's own button.
  expect(link.getBoundingClientRect().left).toBeGreaterThanOrEqual(row.getBoundingClientRect().right)
  expect(link.getBoundingClientRect().right).toBeLessThanOrEqual(host!.getBoundingClientRect().right)
  // Tall enough for a finger, with the row's own target all around it.
  expect(link.getBoundingClientRect().height).toBeGreaterThanOrEqual(24)
  // The caret closes the row, after the button, and opens the group as the rest of the row does.
  const caret = row.parentElement!.lastElementChild!
  expect(caret.getBoundingClientRect().left).toBeGreaterThanOrEqual(link.getBoundingClientRect().right)
  const underCaret = () => {
    const { x, y, width, height } = caret.getBoundingClientRect()
    return document.elementFromPoint(x + width / 2, y + height / 2) as HTMLElement
  }
  expect(underCaret()).toBe(row)
  // Nothing inside the row's button spills out under the link.
  for (const part of row.children) {
    expect(part.getBoundingClientRect().right).toBeLessThanOrEqual(row.getBoundingClientRect().right + 1)
  }

  // With room, the badges stand beside the link.
  await act(async () => { host!.style.width = '720px' })
  const badge = [...host!.querySelectorAll('span')].find(span => span.textContent === 'Asked elsewhere')!
  expect(badge.getBoundingClientRect().width).toBeGreaterThan(0)

  // Turned, the caret still closes the group it opened.
  await act(async () => underCaret().click())
  expect(row.getAttribute('aria-expanded')).toBe('true')
  await act(async () => underCaret().click())
  expect(row.getAttribute('aria-expanded')).toBe('false')
})

it('opens one group at a time, and keeps focus on the row that was pressed', async () => {
  await render({ groups: [
    group([request(1, 'Append a slide')], 1, 'Road trip 2026'),
    group([request(2, 'Create an event')], 2, 'Team calendar'),
  ] })

  const rows = () => [...host!.querySelectorAll('button[aria-expanded]')]
    .filter(b => (b.textContent ?? '').includes('action'))
  const [slides, calendar] = rows()

  await input(() => userEvent.click(slides))
  expect(slides.getAttribute('aria-expanded')).toBe('true')
  expect(document.activeElement).toBe(slides)

  await input(() => userEvent.click(calendar))
  // Two expanded bodies would push the tray past any height the composer stack can give it.
  expect(rows()[0].getAttribute('aria-expanded')).toBe('false')
  expect(rows()[1].getAttribute('aria-expanded')).toBe('true')
  expect(document.activeElement).toBe(rows()[1])
})

it('reaches every group and its decisions by keyboard alone', async () => {
  await render({ groups: [
    group([request(1, 'Append a slide')], 1, 'Road trip 2026'),
    group([request(2, 'Create an event')], 2, 'Team calendar'),
  ] })

  const slides = host!.querySelector<HTMLButtonElement>('button[aria-expanded]')!
  slides.focus()
  expect(slides.getAttribute('aria-expanded')).toBe('false')
  await input(() => userEvent.keyboard('{Enter}'))
  expect(slides.getAttribute('aria-expanded')).toBe('true')

  // Opening a group puts its decisions in the tab order right after it, rather than somewhere a
  // keyboard user has to hunt for.
  await input(() => userEvent.keyboard('{Tab}'))
  expect((document.activeElement as HTMLElement).textContent).toBe('Append a slide')
  await input(() => userEvent.keyboard('{Tab}'))
  expect((document.activeElement as HTMLElement).textContent).toBe('Reject')
  await input(() => userEvent.keyboard('{Tab}'))
  expect((document.activeElement as HTMLElement).textContent).toBe('Approve')
})

it('shows a restricted request in full', async () => {
  await render({
    groups: [group([
      request(1, 'Append a slide', [{ label: 'Event', kind: 'json', value: BIG_JSON }]),
      request(2, 'Append another slide'),
    ], 1, 'Road trip 2026')],
    restricted: true,
  })

  await input(() => userEvent.click(host!.querySelector('button[aria-expanded="false"]')!))

  // The caps are dropped on purpose while restricted: the approver is the leak check, so the
  // whole field is laid out and the tray scrolls to it rather than clipping it.
  const json = [...host!.querySelectorAll('pre')].find(pre => pre.textContent === BIG_JSON)!
  expect(json.scrollHeight).toBeLessThanOrEqual(json.clientHeight + 1)
})
