/* eslint-disable react/react-in-jsx-scope */
// The row of feedback pills in Chromium: what each says and where it goes, and the row scrolled
// sideways, where a pill's focus ring must stay whole inside it.

import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { FeedbackReportPills, pillText, type FeedbackPillReport, type FeedbackReportPillsProps } from './FeedbackReportPills'
import '@/styles.css'

let container: HTMLDivElement
let root: Root

beforeEach(() => {
  container = document.body.appendChild(document.createElement('div'))
  container.style.width = '480px'
  root = createRoot(container)
})

afterEach(() => {
  act(() => root.unmount())
  container.remove()
})

const REPORTS: FeedbackPillReport[] = [
  { id: 'r-1', text: 'The chart is blank\nIt worked last week.', status: 'answered', unseen: true },
  { id: 'r-2', text: 'The export drops the last column of every sheet', status: 'closed', unseen: false },
]

const render = (props: Partial<FeedbackReportPillsProps> = {}) => act(() => root.render(
  <FeedbackReportPills label="Your feedback about this workspace" reports={REPORTS} hrefOf={(id) => `/feedback?report=${id}`} onOpen={() => {}} {...props} />,
))

const row = () => container.querySelector<HTMLElement>('ul[aria-label="Your feedback about this workspace"]')!
const pills = () => [...row().querySelectorAll<HTMLElement>('li > *')]

it('cuts a first line short at 28 characters, with an ellipsis, and leaves a shorter one whole', () => {
  expect(pillText('The chart is blank\nIt worked last week.')).toBe('The chart is blank')
  expect(pillText('The export drops the last column of every sheet')).toBe('The export drops the last co…')
  expect(pillText('x'.repeat(28))).toBe('x'.repeat(28))
})

it('draws each report as a link to it, named by its first line, its status and a new reply', async () => {
  const onOpen = vi.fn<(id: string) => void>()
  await render({ onOpen })

  const [first, second] = pills()
  expect(first.tagName).toBe('A')
  expect(first.getAttribute('href')).toBe('/feedback?report=r-1')
  expect(first.getAttribute('aria-label')).toBe('The chart is blank, Answered, new reply')
  expect(first.textContent).toBe('The chart is blankAnswered')
  expect(second.getAttribute('aria-label')).toBe('The export drops the last co…, Closed')
  expect(first.hasAttribute('target')).toBe(false)

  await act(async () => second.click())
  expect(onOpen).toHaveBeenCalledWith('r-2')
})

it('opens each in another tab, without going there in place, when asked to', async () => {
  const onOpen = vi.fn<(id: string) => void>()
  await render({ onOpen, opens: 'newTab' })
  const [first] = pills()
  expect(first.getAttribute('target')).toBe('_blank')
  expect(first.getAttribute('rel')).toBe('noopener noreferrer')
  expect(first.getAttribute('href')).toBe('/feedback?report=r-1')

  // The click is the browser's: the test only keeps it from opening a tab.
  const untouched = vi.fn<(prevented: boolean) => void>()
  const stop = (event: MouseEvent) => { untouched(event.defaultPrevented); event.preventDefault() }
  document.addEventListener('click', stop)
  await act(async () => first.click())
  document.removeEventListener('click', stop)

  expect(untouched).toHaveBeenCalledWith(false)
  expect(onOpen).not.toHaveBeenCalled()
})

it('draws them as plain text, with nothing to press, when they go nowhere', async () => {
  await render({ opens: 'nowhere' })
  expect(row().querySelectorAll('a, button')).toHaveLength(0)
  expect(pills().map((pill) => pill.textContent)).toEqual(['The chart is blankAnswered', 'The export drops the last co…Closed'])
})

it('scrolls fifty pills sideways under a thin scrollbar, each one’s focus ring whole inside the row', async () => {
  const reports = Array.from({ length: 50 }, (_, index): FeedbackPillReport => ({ id: `m-${index}`, text: `Report ${index + 1} about the chart`, status: 'new', unseen: index % 7 === 0 }))
  await render({ reports })

  expect(pills()).toHaveLength(50)
  expect(row().scrollWidth).toBeGreaterThan(row().clientWidth)
  expect(getComputedStyle(row()).scrollbarWidth).toBe('thin')
  // One line of pills: nothing wraps, and nothing scrolls down.
  expect(new Set(pills().map((pill) => pill.getBoundingClientRect().top)).size).toBe(1)

  // What the row shows, inside its edges and above its scrollbar.
  const shown = () => {
    const box = row().getBoundingClientRect()
    return { left: box.left, top: box.top, right: box.left + row().clientWidth, bottom: box.top + row().clientHeight }
  }
  const RING = 2
  for (const pill of [pills()[0], pills()[24], pills()[49]]) {
    await act(async () => pill.focus())
    expect(document.activeElement).toBe(pill)
    const box = pill.getBoundingClientRect()
    expect(box.left - RING).toBeGreaterThanOrEqual(shown().left)
    expect(box.top - RING).toBeGreaterThanOrEqual(shown().top)
    expect(box.right + RING).toBeLessThanOrEqual(shown().right)
    expect(box.bottom + RING).toBeLessThanOrEqual(shown().bottom)
  }
  expect(row().scrollLeft).toBeGreaterThan(0)
})
