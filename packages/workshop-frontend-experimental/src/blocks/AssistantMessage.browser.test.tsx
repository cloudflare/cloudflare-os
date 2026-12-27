/* eslint-disable react/react-in-jsx-scope */
// A reply's files of its workspace, in Chromium: an image is read once it nears the screen, which
// takes an IntersectionObserver and layout, and drawn from the bytes it was given.

import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { AssistantDraft, AssistantMessage, type MessageFiles } from './AssistantMessage'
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

const SVG = new TextEncoder().encode('<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 8 8"><rect width="8" height="8"/></svg>')
const TEXT = 'The [report](worktree://out/q3%20report.csv) and ![a chart](worktree://out/chart.svg), but not [the old one](worktree://out/gone.csv).'

it('downloads a file the reply links to, shows one it draws, and names one it could not pin', async () => {
  const onDownload = vi.fn<MessageFiles['onDownload']>(async () => {})
  const loadImage = vi.fn<MessageFiles['loadImage']>(async () => ({ content: SVG, type: 'image/svg+xml' }))
  const read = vi.fn<MessageFiles['read']>(async () => ({ oid: 'a'.repeat(40), stream: new ReadableStream() }))
  const files: MessageFiles = { has: (source) => source !== 'worktree://out/gone.csv', onDownload, loadImage, read }
  root.render(<AssistantMessage text={TEXT} files={files} />)

  const link = await vi.waitUntil(() => [...container.querySelectorAll('button')].find((button) => button.textContent === 'report'))
  link.click()
  expect(onDownload).toHaveBeenCalledExactlyOnceWith('worktree://out/q3%20report.csv')

  const image = await vi.waitUntil(() => container.querySelector('img'))
  expect(loadImage).toHaveBeenCalledExactlyOnceWith('worktree://out/chart.svg', expect.any(AbortSignal))
  expect(image.alt).toBe('a chart')
  // An SVG is only ever shown from an address of no origin.
  expect(image.src).toMatch(/^data:image\/svg\+xml;base64,/)

  expect(container.textContent).toContain('the old one (unavailable)')
  expect(container.querySelector('a')).toBeNull()
})

it('only names the files of a reply that pinned none', async () => {
  root.render(<AssistantMessage text={TEXT} />)
  await vi.waitUntil(() => container.textContent?.includes('report'))
  expect(container.querySelector('a, img')).toBeNull()
  expect(container.innerHTML).not.toContain('worktree:')
})

it('fades in only newly streamed words without re-animating words already shown', async () => {
  const animate = vi.spyOn(Element.prototype, 'animate')
  try {
    root.render(<AssistantDraft text="Hello **world" />)
    await vi.waitUntil(() => container.querySelectorAll('[data-w]').length === 2)
    expect(animate).toHaveBeenCalledTimes(2)

    // Closing `**bold**` remounts `world` inside `<strong>`, which must not flash back to opacity 0.
    animate.mockClear()
    root.render(<AssistantDraft text="Hello **world** today" />)
    await vi.waitUntil(() => container.querySelectorAll('[data-w]').length === 3)
    expect(animate).toHaveBeenCalledTimes(1)
    expect((animate.mock.instances[0] as HTMLElement).textContent).toBe('today')
  } finally {
    animate.mockRestore()
  }
})
