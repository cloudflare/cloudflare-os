/* eslint-disable react/react-in-jsx-scope */
// Markdown that changed, in Chromium: read as it reads or as its source, and its change one more
// choice where it was changed, even while a past version is compared. And a file that is not text,
// shown as what it is.

import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { userEvent } from 'vitest/browser'
import { CodeBrowser, type CodeBrowserProps } from './CodeBrowser'
import '@/styles.css'

let container: HTMLDivElement
let root: Root

beforeEach(() => {
  container = document.body.appendChild(document.createElement('div'))
  container.style.height = '600px'
  root = createRoot(container)
})

afterEach(() => {
  root.unmount()
  container.remove()
})

const render = (change: 'added' | 'modified', props: Partial<CodeBrowserProps> = {}) => root.render(
  <CodeBrowser
    files={{ status: 'ready', files: [{ path: 'notes.md', change }] }}
    shown="notes.md"
    onShow={() => {}}
    file={{ status: 'text', text: '# Notes\n\nThe **new** plan.\n' }}
    before={{ status: 'text', text: change === 'added' ? '' : '# Notes\n\nThe old plan.\n' }}
    {...props}
  />,
)

const choices = () => [...container.querySelectorAll<HTMLButtonElement>('[role="radiogroup"][aria-label="Show it"] [role="radio"]')]
const choose = (label: string) => choices().find((each) => each.textContent === label)!.click()
const chosen = () => choices().find((each) => each.getAttribute('aria-checked') === 'true')?.textContent
// The Markdown as it reads: its words, with none of its marks.
const read = () => container.querySelector('strong')?.textContent

it('reads Markdown that was added, its source a click away, with no change to show apart from it', async () => {
  render('added')
  await vi.waitFor(() => expect(read()).toBe('new'))
  expect(choices().map((each) => each.textContent)).toEqual(['Preview', 'Code'])
  choose('Code')
  await vi.waitFor(() => expect(container.querySelector('.cm-editor')).not.toBeNull())
  expect(read()).toBeUndefined()
})

it('shows Markdown that was changed as its change, and as it reads or its source from there', async () => {
  render('modified')
  await vi.waitFor(() => expect(chosen()).toBe('Changes'))
  expect(choices().map((each) => each.textContent)).toEqual(['Preview', 'Code', 'Changes'])
  choose('Preview')
  await vi.waitFor(() => expect(read()).toBe('new'))
  choose('Changes')
  await vi.waitFor(() => expect(chosen()).toBe('Changes'))
  expect(read()).toBeUndefined()
})

it('reads Markdown in a past version that is compared, not only its change', async () => {
  render('modified', { history: { commits: { status: 'ready', commits: [{ id: 'c1', summary: 'Plan' }] }, comparing: 'c1', onCompare: () => {} } })
  await vi.waitFor(() => expect(chosen()).toBe('Changes'))
  choose('Preview')
  await vi.waitFor(() => expect(read()).toBe('new'))
})

const past = (comparing: string) => ({ history: { commits: { status: 'ready' as const, commits: [{ id: 'c1', summary: 'Plan' }, { id: 'c2', summary: 'Start' }] }, comparing, onCompare: () => {} } })

it('reads Markdown in a past version at once, while what it was is still on its way', async () => {
  render('modified', { ...past('c1'), before: { status: 'loading' } })
  await vi.waitFor(() => expect(choices().length).toBe(3))
  expect(read()).toBeUndefined()
  choose('Preview')
  await vi.waitFor(() => expect(read()).toBe('new'))
})

it('offers no change to show where what it was can’t be had', async () => {
  render('modified', { before: undefined })
  await vi.waitFor(() => expect(read()).toBe('new'))
  expect(choices().map((each) => each.textContent)).toEqual(['Preview', 'Code'])
})

it('opens each past version as its change, whatever the last one was read as', async () => {
  render('modified', past('c1'))
  await vi.waitFor(() => expect(chosen()).toBe('Changes'))
  choose('Preview')
  await vi.waitFor(() => expect(read()).toBe('new'))
  render('modified', past('c2'))
  await vi.waitFor(() => expect(chosen()).toBe('Changes'))
})

it('shows a file that is not text as what it is, even as a change, and saves it from its menu', async () => {
  const onDownload = vi.fn<() => void>()
  const picture = `data:image/svg+xml,${encodeURIComponent('<svg xmlns="http://www.w3.org/2000/svg" width="8" height="8"/>')}`
  root.render(
    <CodeBrowser
      files={{ status: 'ready', files: [{ path: 'art/smiley.png', change: 'added' }] }}
      shown="art/smiley.png"
      onShow={() => {}}
      file={{ status: 'preview', preview: { kind: 'image', url: picture }, details: '2.6KB', onDownload }}
      before={{ status: 'loading' }}
      history={{ commits: { status: 'ready', commits: [{ id: 'c1', summary: 'Add a smiley' }] }, comparing: 'c1', onCompare: () => {} }}
    />,
  )
  await vi.waitFor(() => expect(container.querySelector('img[alt="smiley.png"]')?.getAttribute('src')).toBe(picture))
  expect(container.querySelector('footer')?.textContent).toContain('2.6KB')
  await userEvent.click(container.querySelector<HTMLButtonElement>('button[aria-label="More for smiley.png"]')!)
  const download = await vi.waitFor(() => {
    const item = [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')].find((each) => each.textContent === 'Download')
    expect(item).toBeDefined()
    expect(item!.getAttribute('aria-disabled')).not.toBe('true')
    return item!
  })
  await userEvent.click(download)
  expect(onDownload).toHaveBeenCalledOnce()
})

it('keeps its menu in reach as narrow as a pane can be, with Markdown’s change to choose', async () => {
  container.style.width = '320px'
  render('modified', { history: { commits: { status: 'ready', commits: [] }, onCompare: () => {} } })
  await vi.waitFor(() => expect(chosen()).toBe('Changes'))
  const header = container.querySelector('header')!.getBoundingClientRect()
  const beyond = [...container.querySelectorAll('header button')]
    .filter((button) => button.getBoundingClientRect().right > header.right)
    .map((button) => button.getAttribute('aria-label') ?? button.textContent)
  expect(beyond).toEqual([])
  // And the file's name is still there to read.
  expect(container.querySelector('h3 button')!.getBoundingClientRect().width).toBeGreaterThan(48)
})
