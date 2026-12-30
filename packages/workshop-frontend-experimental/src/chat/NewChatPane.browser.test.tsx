/* eslint-disable react/react-in-jsx-scope */
// The home page's composer over a made-up backend, as the app draws it: what it opens with, what
// it keeps, and how the files of a chat that does not exist yet get to the workspace it starts in.

import { useState } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { userEvent } from 'vitest/browser'
import { OutputsFeedProvider } from '@/library/OutputsFeedProvider'
import { endKeptDrafts, forgetKeptDrafts, readKeptDraft, resumeKeptDrafts, writeKeptDraft } from '@/prefs/keptDrafts'
import { ApiContext } from '@/rpc/ApiContext'
import { ConnectionNotice } from '@/rpc/ConnectionNotice'
import { ConnectionNoticeContext } from '@/rpc/ConnectionNoticeContext'
import { PublicApiContext } from '@/rpc/PublicApiContext'
import { WorkspacesProvider } from '@/workspaces/WorkspacesProvider'
import { createMockApi, MOCK_WORKSPACE_ID } from './mock/mockApi'
import { SCENARIOS } from './mock/scenarios'
import { NewChatPane, type NewChatPaneProps } from './NewChatPane'
import { TOO_MANY_FILES } from './uploadAttachments'
import '@/styles.css'

let container: HTMLDivElement
let root: Root

beforeEach(async () => {
  // Reset Playwright's pointer from any earlier browser test so mounting the composer under a
  // leftover cursor position never fires `onPointerEnter` before the test interacts with it.
  await userEvent.unhover(document.body)
  container = document.body.appendChild(document.createElement('div'))
  root = createRoot(container)
})

afterEach(() => {
  root.unmount()
  container.remove()
  forgetKeptDrafts()
  // As on a page nobody is signing out of.
  resumeKeptDrafts()
})

type Start = NewChatPaneProps['start']

// Home, with no workspace chosen: one is made when it is asked for, and is then where the chat starts.
const Home = ({ start, ensured, ...props }: Partial<NewChatPaneProps> & { start: Start; ensured?: () => void }) => {
  const [made, setMade] = useState<string>()
  return (
    <NewChatPane
      greeting="Hello Ada"
      listCommands={async () => []}
      onStarted={async () => {}}
      startIn={made}
      ensureWorkspace={async () => {
        ensured?.()
        setMade(MOCK_WORKSPACE_ID)
      }}
      {...props}
      start={start}
    />
  )
}

const render = (props: Parameters<typeof Home>[0]) => {
  const { session, publicApi } = createMockApi(SCENARIOS.find(({ id }) => id === 'plain')!)
  root.render(
    <ConnectionNoticeContext value={new ConnectionNotice()}>
      <ApiContext value={session}>
        <WorkspacesProvider>
          <OutputsFeedProvider>
            <PublicApiContext value={publicApi}>
              <Home {...props} />
            </PublicApiContext>
          </OutputsFeedProvider>
        </WorkspacesProvider>
      </ApiContext>
    </ConnectionNoticeContext>,
  )
}

const field = () => container.querySelector<HTMLElement>('[aria-label="Message"]')
// What is written in it, without the editor's own marks.
const words = () => field()?.textContent?.replaceAll('\u200b', '')
const sendButton = () => container.querySelector<HTMLButtonElement>('button[aria-label="Send"]')
// The whole page is drawn over a backend that answers in its own time, so it is given longer than a block is.
const SOON = { timeout: 5000 }

it('opens with what a link asked for, which is the draft from then on, and has it back after a reload', async () => {
  const start = vi.fn<Start>()
  render({ start, initialText: 'Create a daily brief.', draftKey: 'ada/new' })
  await expect.poll(words, SOON).toBe('Create a daily brief.')
  await expect.poll(() => readKeptDraft('ada/new'), SOON).toEqual(['Create a daily brief.'])
  field()!.focus()
  await userEvent.keyboard(' For Mondays.')
  // The page goes and comes back, at home's own address by now.
  root.unmount()
  root = createRoot(container)
  render({ start, draftKey: 'ada/new' })
  await expect.poll(words, SOON).toBe('Create a daily brief. For Mondays.')
  expect(start).not.toHaveBeenCalled()
})

it('makes the workspace for a file added before the chat exists, uploads it there, and starts the chat with it as it is there', async () => {
  const ensured = vi.fn<() => void>()
  const start = vi.fn<Start>(async () => ({ workspaceId: MOCK_WORKSPACE_ID, chatId: 1 }))
  render({ start, ensured })
  await expect.poll(field, SOON).not.toBeNull()
  // Seen, and nothing asked of it yet: no workspace is made for a page that is only opened.
  expect(ensured).not.toHaveBeenCalled()
  await userEvent.upload(container.querySelector<HTMLInputElement>('input[type="file"]')!, new File(['notes'], 'notes.txt', { type: 'text/plain' }))
  await expect.poll(() => ensured.mock.calls.length, SOON).toBe(1)
  // There once the workspace has it: only then can it go.
  await expect.poll(() => container.querySelector('[role="progressbar"]'), SOON).toBeNull()
  await expect.poll(() => sendButton()?.disabled, SOON).toBe(false)
  field()!.focus()
  await userEvent.keyboard('see this{Enter}')
  await expect.poll(() => start.mock.calls.length, SOON).toBe(1)
  const [text, files] = start.mock.calls[0]
  expect(text).toBe('see this')
  expect(files).toEqual([{ oid: expect.stringMatching(/^blob-/), mimeType: 'text/plain', name: 'notes.txt' }])
  expect(ensured).toHaveBeenCalledOnce()
})

it('forgets the draft it opened with once that has gone, sent as it was found', async () => {
  // As a composer kept it: a skill, its fields in the order they were written in then, which is not the order it is read back in.
  const skill = { key: 'skill:brief', name: 'brief', kind: 'skill', title: 'Brief', description: 'Writes a brief' }
  writeKeptDraft('ada/new', [{ type: 'command', data: skill }, 'for Monday'])
  const start = vi.fn<Start>(async () => ({ workspaceId: MOCK_WORKSPACE_ID, chatId: 1 }))
  render({ start, draftKey: 'ada/new' })
  await expect.poll(words, SOON).toContain('for Monday')
  await expect.poll(() => sendButton()?.disabled, SOON).toBe(false)
  sendButton()!.click()
  await expect.poll(() => start.mock.calls.length, SOON).toBe(1)
  expect(start.mock.calls[0][3]).toMatchObject({ key: 'skill:brief' })
  // Its composer is gone by the time the message has: the draft is not there for home to open with again.
  await expect.poll(() => readKeptDraft('ada/new'), SOON).toBeUndefined()
})

it('puts a message that did not go back in the draft without writing over one another tab has kept since', async () => {
  let fail!: (error: Error) => void
  const start = vi.fn<Start>(() => new Promise((_, reject) => { fail = reject }))
  render({ start, draftKey: 'ada/new' })
  await expect.poll(field, SOON).not.toBeNull()
  field()!.focus()
  await userEvent.keyboard('the first message{Enter}')
  await expect.poll(() => start.mock.calls.length, SOON).toBe(1)
  // Another tab writes home's draft while this one's message is still going.
  localStorage.setItem('workshop-app:draft:ada/new', JSON.stringify({ at: Date.now() + 1, by: 'another-tab', draft: ['a second thought'] }))
  fail(new Error('Could not start.'))
  // This tab has its own words back, and the other's are still what a reload there opens with.
  await expect.poll(words, SOON).toBe('the first message')
  expect(readKeptDraft('ada/new')).toEqual(['a second thought'])
})

it('keeps no draft again for a first message that fails once signing out has begun', async () => {
  let fail!: (error: Error) => void
  const start = vi.fn<Start>(() => new Promise((_, reject) => { fail = reject }))
  render({ start, draftKey: 'ada/new' })
  await expect.poll(field, SOON).not.toBeNull()
  field()!.focus()
  await userEvent.keyboard('the first message{Enter}')
  await expect.poll(() => start.mock.calls.length, SOON).toBe(1)
  // Signing out forgets the drafts, and the page, which may yet stay, is still up for a moment.
  endKeptDrafts(false)
  fail(new Error('Could not start.'))
  // The words are back in the draft, for a page that stays, and are not kept to outlast the sign-out.
  await expect.poll(words, SOON).toBe('the first message')
  expect(readKeptDraft('ada/new')).toBeUndefined()
})

it('keeps nothing of a draft that is changed by what is only read once signing out has begun', async () => {
  let fail!: (error: Error) => void
  const start = vi.fn<Start>(() => new Promise((_, reject) => { fail = reject }))
  render({ start, draftKey: 'ada/new' })
  await expect.poll(field, SOON).not.toBeNull()
  field()!.focus()
  await userEvent.keyboard('the first message{Enter}')
  await expect.poll(() => start.mock.calls.length, SOON).toBe(1)
  // Signing out, from a page that is sure to go.
  endKeptDrafts(true)
  fail(new Error('Could not start.'))
  await expect.poll(words, SOON).toBe('the first message')
  // The format the page asked for is only known now, and becomes the draft's: a change nobody wrote.
  render({ start, draftKey: 'ada/new', format: { noun: 'Document', icon: 'fileText', onRemove: () => {} } })
  await expect.poll(() => container.querySelector('[data-billow-item]'), SOON).not.toBeNull()
  expect(readKeptDraft('ada/new')).toBeUndefined()
})

const file = (name: string) => new File([name], `${name}.txt`, { type: 'text/plain' })

it('keeps a file given under a first message that is still going out of the draft, so one that does not go has room for another', async () => {
  let fail!: (error: Error) => void
  const start = vi.fn<Start>(() => new Promise((_, reject) => { fail = reject }))
  render({ start })
  await expect.poll(field, SOON).not.toBeNull()
  const input = () => container.querySelector<HTMLInputElement>('input[type="file"]')!
  // One short of all a message carries.
  await userEvent.upload(input(), ['a', 'b', 'c', 'd'].map(file))
  await expect.poll(() => sendButton()?.disabled, SOON).toBe(false)
  field()!.focus()
  await userEvent.keyboard('see these{Enter}')
  await expect.poll(() => start.mock.calls.length, SOON).toBe(1)
  // The composer under the message that is going is another one, which the draft does not come back from.
  await userEvent.upload(input(), file('e'))
  fail(new Error('Could not start.'))
  await expect.poll(() => container.textContent, SOON).toContain('Could not start.')
  // The draft is back with the four it had: the fifth is its last, not one too many.
  await userEvent.upload(input(), file('f'))
  await expect.poll(() => sendButton()?.disabled, SOON).toBe(false)
  expect(container.textContent).not.toContain(TOO_MANY_FILES)
})

it('holds how the chat keeps its changes once the first message is on its way, which took the one chosen', async () => {
  // Never answered: the message stays on its way.
  const start = vi.fn<Start>(() => new Promise(() => {}))
  render({ start, startIn: MOCK_WORKSPACE_ID })
  await expect.poll(field, SOON).not.toBeNull()
  const choices = async () => {
    // Clicked as the page has them: the test's own frame is smaller than the page it draws.
    container.querySelector<HTMLElement>('button[aria-label^="Chat settings"]')!.click()
    ;(await vi.waitUntil(() => [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')].find((item) => item.textContent?.includes('Changes')))).click()
    const radios = await vi.waitUntil(() => {
      const found = [...document.querySelectorAll<HTMLElement>('[role="menuitemradio"]')]
      return found.length ? found : undefined
    })
    const held = radios.map((radio) => [radio.textContent?.match(/Review|Auto/)?.[0], radio.hasAttribute('data-disabled') || radio.getAttribute('aria-disabled') === 'true'])
    await userEvent.keyboard('{Escape}{Escape}')
    return held
  }
  expect(await choices()).toEqual([['Review', false], ['Auto', false]])

  field()!.focus()
  await userEvent.keyboard('Hello')
  sendButton()!.click()
  await expect.poll(() => start.mock.calls.length, SOON).toBe(1)
  expect(start.mock.calls[0].at(-1)).toBe('review')
  expect(await choices()).toEqual([['Review', false], ['Auto', true]])
})

it('opens the chat as the page has it once it is made, not as it was when the message was sent', async () => {
  let made: (chat: { workspaceId: string; chatId: number }) => void = () => {}
  const start = vi.fn<Start>(() => new Promise((resolve) => { made = resolve }))
  const then = vi.fn<NewChatPaneProps['onStarted']>(async () => {})
  const now = vi.fn<NewChatPaneProps['onStarted']>(async () => {})
  render({ start, startIn: MOCK_WORKSPACE_ID, onStarted: then })
  await expect.poll(field, SOON).not.toBeNull()
  field()!.focus()
  await userEvent.keyboard('Hello')
  sendButton()!.click()
  await expect.poll(() => start.mock.calls.length, SOON).toBe(1)
  // Something is opened from the library while it goes: the page is drawn again with it.
  render({ start, startIn: MOCK_WORKSPACE_ID, onStarted: now, sendingHeader: <output>Opened</output> })
  await expect.poll(() => container.querySelector('output'), SOON).not.toBeNull()
  made({ workspaceId: MOCK_WORKSPACE_ID, chatId: 3 })
  await expect.poll(() => now.mock.calls.length, SOON).toBe(1)
  expect(now).toHaveBeenCalledWith({ workspaceId: MOCK_WORKSPACE_ID, chatId: 3 })
  expect(then).not.toHaveBeenCalled()
})
