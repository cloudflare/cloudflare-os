/* eslint-disable react/react-in-jsx-scope */
// The composer's draft, in Chromium: where the focus and the cursor are as it is written in, given
// things and sent, which is the browser's own doing in an editor and nothing jsdom has.

import type { Ref } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { userEvent } from 'vitest/browser'
import { forgetKeptDrafts, readKeptDraft } from '@/prefs/keptDrafts'
import { Composer, type ComposerHandle, type ComposerProps } from './Composer'
import type { ComposerCommand } from './composerCommand'
import type { ComposerConnection } from './ComposerConnectionLines'
import type { DraftFocus, DraftFormat } from './composerDraft'
import type { AttachmentUpload, ComposerUploads } from './useComposerAttachments'
// As the app draws it: how a draft keeps its spaces, for one, is its styles' doing.
import '@/styles.css'

const plan: ComposerConnection = { key: 'plan', title: 'Q3 plan', kind: 'Doc', service: { name: 'Google' } }
const repo: ComposerConnection = { key: 'repo', title: 'cloudflare/gadgets', kind: 'Repository', service: { name: 'GitHub' } }
const brief: ComposerCommand = { key: 'brief', name: 'meeting-brief', title: 'Meeting Brief', description: 'Before a meeting.', kind: 'skill' }
const asDocument: DraftFormat = { noun: 'Document', icon: 'fileText' }
const asSlides: DraftFormat = { noun: 'Slides', icon: 'presentation' }
// What the viewer is looking at beside the draft: a gadget, and then a spot in it, which is another offer.
const budget: DraftFocus = { offer: 1, gadgetId: 7, title: 'Budget' }
const cell: DraftFocus = { offer: 2, gadgetId: 7, title: 'Budget', spot: { anchor: 'cell/B7', label: 'Q3 › cell B7', context: 'Net revenue: 1,204,331' } }

let container: HTMLDivElement
let root: Root

beforeEach(() => {
  container = document.body.appendChild(document.createElement('div'))
  root = createRoot(container)
})

afterEach(() => {
  root.unmount()
  container.remove()
  forgetKeptDrafts()
  vi.unstubAllGlobals()
})

const render = async (props: Partial<ComposerProps> & { ref?: Ref<ComposerHandle> }) => {
  const onSend = vi.fn<ComposerProps['onSend']>(props.onSend ?? (() => true))
  root.render(<Composer {...props} onSend={onSend} />)
  await expect.poll(() => {
    field()?.focus()
    return focused()
  }).toBe('Message')
  return onSend
}

// Nothing here waits on React by hand: what the page comes to is asked until it has (`expect.poll`).
const field = () => container.querySelector<HTMLElement>('[aria-label="Message"]')
const focused = () => document.activeElement?.getAttribute('aria-label') ?? document.activeElement?.tagName
// What the draft's words are: what is in it besides its pills.
const words = () => [...(field()?.childNodes ?? [])].filter((node) => !(node instanceof HTMLElement && node.dataset.billowItem)).map((node) => node.textContent).join('').replaceAll('\u200b', '')
// Its pills, each by its name.
const pills = () => [...(field()?.querySelectorAll('[data-billow-item] .chip-name') ?? [])].map((name) => name.textContent)
const type = (keys: string) => userEvent.keyboard(keys)
// What the line over the draft says the agent will see, or won't: nothing where there is no line.
const seen = () => container.querySelector('form [aria-label^="Don’t let the agent see"]')?.parentElement?.textContent?.replace(/^Agent sees/, '') ?? null
// What is said of the line as it changes: nothing as it is first shown.
const spoken = () => [...container.querySelectorAll('form [role="status"]')].map((each) => each.textContent).filter((text) => text?.startsWith('The agent'))

it('keeps the focus while a message is on its way, and is ready for the next once it has gone', async () => {
  let went!: (went: boolean) => void
  const onSend = await render({ onSend: () => new Promise<boolean>((resolve) => (went = resolve)) })
  await type('hello there{Enter}')
  await expect.poll(() => onSend.mock.calls).toEqual([['hello there', [], undefined, undefined]])
  // Not written in meanwhile, nor left.
  await type('lost')
  await expect.poll(words).toBe('hello there')
  await expect.poll(focused).toBe('Message')
  went(true)
  await expect.poll(words).toBe('')
  await expect.poll(focused).toBe('Message')
  await type('next')
  await expect.poll(words).toBe('next')
})

it('leaves a message that did not go as it was, to send again', async () => {
  const onSend = await render({ onSend: async () => false })
  await type('hello{Enter}')
  await expect.poll(words).toBe('hello')
  await expect.poll(focused).toBe('Message')
  await type(' again{Enter}')
  await expect.poll(() => onSend.mock.lastCall).toEqual(['hello again', [], undefined, undefined])
})

it('lets go of what went, and keeps what the draft was given meanwhile', async () => {
  let went!: (went: boolean) => void
  const composer: { current: ComposerHandle | null } = { current: null }
  const onSend = await render({ ref: composer, onSend: () => new Promise<boolean>((resolve) => (went = resolve)) })
  composer.current!.addConnection(plan)
  await type('read it{Enter}')
  await expect.poll(() => onSend.mock.calls).toEqual([['read it', [], undefined, [plan]]])
  composer.current!.addConnection(repo)
  went(true)
  await expect.poll(words).toBe('')
  await expect.poll(pills).toEqual(['cloudflare/gadgets'])
})

it('keeps what is written after the pills, and takes the last pill off by Backspace at the start of the words', async () => {
  const composer: { current: ComposerHandle | null } = { current: null }
  const onSend = await render({ ref: composer })
  composer.current!.addConnection(plan)
  composer.current!.addConnection(repo)
  await type('two')
  // As far towards the start as the cursor goes is the start of the words. By the arrow keys,
  // as Home is not a key that moves the cursor on every system.
  await type('{ArrowLeft>8/}one ')
  await expect.poll(words).toBe('one two')
  await expect.poll(pills).toEqual(['Q3 plan', 'cloudflare/gadgets'])
  await type('{ArrowLeft>8/}{Backspace}')
  await expect.poll(pills).toEqual(['Q3 plan'])
  await expect.poll(words).toBe('one two')
  await type('{Enter}')
  await expect.poll(() => onSend.mock.calls).toEqual([['one two', [], undefined, [plan]]])
})

it('opens the add menu at a slash, and gives what was typed back to the draft when it finds nothing', async () => {
  const onSend = await render({ commands: [brief] })
  await type('/')
  await expect.poll(focused).toBe('Search what to add')
  // A space straight away: the slash was meant as one.
  await type(' ')
  await expect.poll(focused).toBe('Message')
  await type('4')
  await expect.poll(words).toBe('/ 4')
  await type('{Enter}')
  await expect.poll(() => onSend.mock.calls).toEqual([['/ 4', [], undefined, undefined]])
})

it('writes a path straight through, whatever the add menu makes of its start', async () => {
  const onSend = await render({ commands: [brief] })
  await type('/usr/bin')
  await expect.poll(focused).toBe('Message')
  await expect.poll(words).toBe('/usr/bin')
  await type('{Enter}')
  await expect.poll(() => onSend.mock.calls).toEqual([['/usr/bin', [], undefined, undefined]])
})

it('sends with the skill chosen after a slash, which then goes from the words', async () => {
  const onSend = await render({ commands: [brief] })
  await type('/')
  await expect.poll(focused).toBe('Search what to add')
  await type('meeting')
  await type('{Enter}')
  await expect.poll(pills).toEqual(['Meeting Brief'])
  await expect.poll(focused).toBe('Message')
  await expect.poll(words).toBe('')
  await type('for Tuesday{Enter}')
  await expect.poll(() => onSend.mock.calls).toEqual([['for Tuesday', [], brief, undefined]])
})

it('keeps a draft that starts with a format while the agent is working, and says why it waits', async () => {
  const onSend = await render({ stop: { waiting: [], onStop: () => false }, format: { value: asDocument, onChange: () => {} } })
  await type('make it short{Enter}')
  await expect.poll(() => container.querySelector('[role="alert"]')?.textContent).toBe('Formats can be used once the agent has finished.')
  expect(container.querySelector('[aria-label="Send"]')).toBeNull()
  expect(onSend).not.toHaveBeenCalled()
  expect(words()).toBe('make it short')
  expect(pills()).toEqual(['Document'])
})

it('makes a link a connection where it is written, keeping the link there, and not once the link was deleted meanwhile', async () => {
  const composer: { current: ComposerHandle | null } = { current: null }
  const onSend = await render({ ref: composer })
  await type('see https://x.example/doc ')
  await expect.poll(pills).toEqual(['x.example'])
  // The space after it, then the link.
  await type('{Backspace}{Backspace}')
  await expect.poll(pills).toEqual([])
  expect(composer.current!.addConnection(plan, 'https://x.example/doc')).toBe(false)
  await type('https://x.example/doc ')
  await expect.poll(pills).toEqual(['x.example'])
  expect(composer.current!.addConnection(repo, 'https://x.example/doc')).toBe(true)
  await expect.poll(pills).toEqual(['cloudflare/gadgets', 'x.example'])
  await type('{Enter}')
  await expect.poll(() => onSend.mock.calls).toEqual([['see https://x.example/doc', [], undefined, [repo]]])
})

// A link in the draft as whoever connects them says it stands: a line while it waits on something.
const DOC = 'https://x.example/doc'
const connecting: ComposerConnection = { ...repo, key: `link:${DOC}`, pending: true }
const linked = (lines: ComposerConnection[]): ComposerProps['links'] => ({ lines, onFound: () => {}, onRemove: () => {}, onPresent: () => {}, onSent: () => {} })

it('takes a message sent while its link is still connecting, and sends it with the connection once it is made', async () => {
  const composer: { current: ComposerHandle | null } = { current: null }
  const onSend = await render({ ref: composer, links: linked([connecting]) })
  await type(`see ${DOC} {Enter}`)
  // Taken, as one on its way is: not sent yet, nor written in meanwhile.
  await expect.poll(() => container.querySelector('form')?.getAttribute('aria-busy')).toBe('true')
  await type('lost')
  expect(onSend).not.toHaveBeenCalled()
  expect(words()).toBe('see  ')
  // Made: its pill is in the draft and its line has gone, as whoever connects it does both at once.
  expect(composer.current!.addConnection(repo, DOC)).toBe(true)
  root.render(<Composer ref={composer} onSend={onSend} links={linked([])} />)
  await expect.poll(() => onSend.mock.calls).toEqual([[`see ${DOC}`, [], undefined, [repo]]])
  await expect.poll(words).toBe('')
  await type('next')
  await expect.poll(words).toBe('next')
})

it('sends a message that waited on a link as the link it is where it could not be connected, and hands back one whose link needs asking first', async () => {
  const onSend = await render({ links: linked([connecting]) })
  await type(`see ${DOC} {Enter}`)
  await expect.poll(() => container.querySelector('form')?.getAttribute('aria-busy')).toBe('true')
  root.render(<Composer onSend={onSend} links={linked([{ ...connecting, pending: undefined, problem: 'Couldn’t connect it: no access' }])} />)
  await expect.poll(() => onSend.mock.calls).toEqual([[`see ${DOC}`, [], undefined, undefined]])
  await expect.poll(words).toBe('')

  root.render(<Composer onSend={onSend} links={linked([connecting])} />)
  await type(`and ${DOC} {Enter}`)
  await expect.poll(() => container.querySelector('form')?.getAttribute('aria-busy')).toBe('true')
  const addOnSend = vi.fn<() => void>()
  root.render(<Composer onSend={onSend} links={linked([{ ...connecting, pending: undefined, caution: true, note: 'Only you could open the workspace', addOnSend }])} />)
  // A draft again, with its caution to read: nothing was added or sent for it.
  await expect.poll(() => container.querySelector('form')?.getAttribute('aria-busy')).toBeNull()
  await type('more')
  await expect.poll(words).toBe('and  more')
  expect(addOnSend).not.toHaveBeenCalled()
  expect(onSend).toHaveBeenCalledTimes(1)
})

it('opens with the connections a draft that did not go was given', async () => {
  const onSend = await render({ initialDraft: { text: 'read it', files: [], connections: [plan] } })
  await expect.poll(pills).toEqual(['Q3 plan'])
  await type('{Enter}')
  await expect.poll(() => onSend.mock.calls).toEqual([['read it', [], undefined, [plan]]])
})

it('keeps the format chosen since when what was written before is undone', async () => {
  const onChange = vi.fn<(format: DraftFormat | undefined) => void>()
  const onSend = await render({ format: { value: asDocument, onChange } })
  await type('a short note')
  root.render(<Composer onSend={onSend} format={{ value: asSlides, onChange }} />)
  await expect.poll(pills).toEqual(['Slides'])
  await type('{Control>}z{/Control}')
  await expect.poll(words).toBe('')
  expect(pills()).toEqual(['Slides'])
  expect(onChange).not.toHaveBeenCalled()
})

it('opens with the draft that was kept there, to carry on from its end, and keeps nothing once it has gone', async () => {
  await render({ draftKey: 'ada/chat/w/4', commands: [brief] })
  await type('/')
  await type('meeting{Enter}')
  await expect.poll(pills).toEqual(['Meeting Brief'])
  await type('see https://x.example/doc for Tues')
  await expect.poll(pills).toEqual(['Meeting Brief', 'x.example'])
  // The page goes, and comes back.
  root.unmount()
  root = createRoot(container)
  const onSend = await render({ draftKey: 'ada/chat/w/4' })
  await expect.poll(pills).toEqual(['Meeting Brief', 'x.example'])
  await expect.poll(words).toBe('see  for Tues')
  await type('day{Enter}')
  await expect.poll(() => onSend.mock.calls).toEqual([['see https://x.example/doc for Tuesday', [], brief, undefined]])
  await expect.poll(words).toBe('')
  expect(readKeptDraft('ada/chat/w/4')).toBeUndefined()
})

it('keeps each draft apart, and what one is given to start with in place of what was kept', async () => {
  await render({ draftKey: 'ada/chat/w/4' })
  await type('for this chat')
  await expect.poll(() => readKeptDraft('ada/chat/w/4')).toEqual(['for this chat'])
  root.unmount()
  root = createRoot(container)
  await render({ draftKey: 'ada/chat/w/5' })
  expect(words()).toBe('')
  root.unmount()
  root = createRoot(container)
  // As a prompt link's words are: the draft from then on, so they are kept as they are.
  await render({ draftKey: 'ada/chat/w/4', initialDraft: { text: 'from a link', files: [] } })
  await expect.poll(words).toBe('from a link')
  expect(readKeptDraft('ada/chat/w/4')).toEqual(['from a link'])
})

it('keeps nothing again for a change that leaves what is kept as it was, which another tab may have kept over since', async () => {
  const onSend = await render({ draftKey: 'ada/chat/w/4' })
  await type('first thoughts')
  await expect.poll(() => readKeptDraft('ada/chat/w/4')).toEqual(['first thoughts'])
  // Another tab keeps a newer draft of the same chat.
  localStorage.setItem('workshop-app:draft:ada/chat/w/4', JSON.stringify({ at: Date.now() + 1, by: 'another-tab', draft: ['second thoughts'] }))
  // What the viewer is looking at comes and changes, which is no part of what is kept.
  root.render(<Composer onSend={onSend} draftKey="ada/chat/w/4" viewing={budget} />)
  await expect.poll(seen).toBe('Budget')
  root.render(<Composer onSend={onSend} draftKey="ada/chat/w/4" viewing={cell} />)
  await expect.poll(seen).toBe('Q3 › cell B7')
  expect(readKeptDraft('ada/chat/w/4')).toEqual(['second thoughts'])
  // Written in again, the draft is this tab's to keep.
  await type('!')
  await expect.poll(() => readKeptDraft('ada/chat/w/4')).toEqual(['first thoughts!'])
})

it('tells whoever has the composer of the format a draft was kept with', async () => {
  await render({ draftKey: 'ada/new', format: { value: asDocument, onChange: () => {} } })
  await type('about the offsite')
  await expect.poll(() => readKeptDraft('ada/new')).toEqual([{ type: 'format', data: asDocument }, 'about the offsite'])
  root.unmount()
  root = createRoot(container)
  const onChange = vi.fn<(format: DraftFormat | undefined) => void>()
  await render({ draftKey: 'ada/new', format: { onChange } })
  await expect.poll(pills).toEqual(['Document'])
  await expect.poll(() => onChange.mock.calls).toEqual([[asDocument]])
})

// A draft whose files are uploaded as they are added, by a keeper the test stands in for: what
// it was told, and the composer drawn again with how far each file has got.
const uploading = async (props: Partial<ComposerProps> = {}) => {
  const told = { onAdd: vi.fn<ComposerUploads['onAdd']>(), onRemove: vi.fn<ComposerUploads['onRemove']>(), onRetry: vi.fn<ComposerUploads['onRetry']>() }
  const onSend = await render({ ...props, uploads: { of: new Map(), ...told } })
  await userEvent.upload(container.querySelector<HTMLInputElement>('input[type="file"]')!, new File(['notes'], 'notes.txt', { type: 'text/plain' }))
  await expect.poll(() => told.onAdd.mock.calls.length).toBe(1)
  const file = told.onAdd.mock.calls[0][0][0]
  const got = (state: AttachmentUpload) => root.render(<Composer {...props} onSend={onSend} uploads={{ of: new Map([[file, state]]), ...told }} />)
  return { onSend, told, file, got }
}
const progress = () => container.querySelector('[role="progressbar"]')
const button = (name: string) => container.querySelector<HTMLElement>(`button[aria-label="${name}"]`)

it('holds a draft whose file is still on its way up, saying how far it has got, and sends it once it is there', async () => {
  const { onSend, file, got } = await uploading()
  field()!.focus()
  await type('see this{Enter}')
  // Still to start: no part of it to say.
  await expect.poll(() => progress()?.getAttribute('aria-label')).toBe('Uploading notes.txt')
  expect(progress()!.hasAttribute('aria-valuenow')).toBe(false)
  expect(button('Send')!.hasAttribute('disabled')).toBe(true)
  got({ status: 'uploading', sent: 2 })
  await expect.poll(() => progress()?.getAttribute('aria-valuenow')).toBe('40')
  await type('{Enter}')
  expect(onSend).not.toHaveBeenCalled()
  got({ status: 'uploaded' })
  await expect.poll(progress).toBeNull()
  await type('{Enter}')
  await expect.poll(() => onSend.mock.calls).toEqual([['see this', [file], undefined, undefined]])
})

it('says why a file did not get there, tries it again when asked, and lets the draft go once it is taken off', async () => {
  const { onSend, told, file, got } = await uploading()
  got({ status: 'failed', message: 'Couldn’t upload notes.txt: The connection was lost.' })
  await expect.poll(() => container.querySelector('[role="alert"]')?.textContent).toBe('Couldn’t upload notes.txt: The connection was lost.')
  field()!.focus()
  await type('see this{Enter}')
  expect(onSend).not.toHaveBeenCalled()
  button('Try uploading notes.txt again')!.click()
  expect(told.onRetry.mock.calls).toEqual([[file]])
  // Its button goes as it is tried, so the draft has the focus.
  await expect.poll(focused).toBe('Message')
  button('Remove notes.txt')!.click()
  await expect.poll(() => told.onRemove.mock.calls).toEqual([[[file]]])
  await expect.poll(() => container.querySelector('[role="alert"]')).toBeNull()
  // Back in the draft, to carry on.
  await expect.poll(focused).toBe('Message')
  await type('{Enter}')
  await expect.poll(() => onSend.mock.calls).toEqual([['see this', [], undefined, undefined]])
})

it('offers no way to try again a file a message cannot carry, and calls off one that is taken off on its way', async () => {
  const { told, file, got } = await uploading()
  got({ status: 'uploading', sent: 1 })
  await expect.poll(() => button('Cancel uploading notes.txt')).not.toBeNull()
  got({ status: 'failed', message: 'notes.txt is larger than 100 MB, the most a file can be.', final: true })
  await expect.poll(() => container.querySelector('[role="alert"]')?.textContent).toBe('notes.txt is larger than 100 MB, the most a file can be.')
  expect(button('Try uploading notes.txt again')).toBeNull()
  got({ status: 'uploading', sent: 1 })
  await expect.poll(() => button('Cancel uploading notes.txt')).not.toBeNull()
  button('Cancel uploading notes.txt')!.click()
  await expect.poll(() => told.onRemove.mock.calls).toEqual([[[file]]])
})

it('tells whoever uploads them of the files a draft opens with, and that they went with its message', async () => {
  const told = { onAdd: vi.fn<ComposerUploads['onAdd']>(), onRemove: vi.fn<ComposerUploads['onRemove']>(), onRetry: vi.fn<ComposerUploads['onRetry']>() }
  const file = new File(['notes'], 'notes.txt', { type: 'text/plain' })
  const onSend = await render({ initialDraft: { text: 'see this', files: [file] }, uploads: { of: new Map([[file, { status: 'uploaded' }]]), ...told } })
  expect(told.onAdd.mock.calls).toEqual([[[file]]])
  await type('{Enter}')
  await expect.poll(() => onSend.mock.calls).toEqual([['see this', [file], undefined, undefined]])
  await expect.poll(() => told.onRemove.mock.calls).toEqual([[[file]]])
})

// A browser's recognizer that hears what the test says it does, and keeps it on the device.
class Recognizer extends EventTarget {
  static made: Recognizer[] = []
  declare processLocally: boolean
  continuous = false
  interimResults = false
  lang = ''
  calls: string[] = []

  constructor() {
    super()
    Recognizer.made.push(this)
  }

  start() {
    this.calls.push('start')
    queueMicrotask(() => this.dispatchEvent(new Event('start')))
  }

  stop() {
    this.calls.push('stop')
  }

  abort() {
    this.calls.push('abort')
  }

  // Everything heard so far, as a browser gives it each time, with those new since `resultIndex`.
  hears(results: { text: string; final?: boolean }[], resultIndex = 0) {
    this.dispatchEvent(Object.assign(new Event('result'), { resultIndex, results: results.map(({ text, final = false }) => ({ isFinal: final, 0: { transcript: text } })) }))
  }
}
Recognizer.prototype.processLocally = false

// A composer in a browser that can dictate, with nothing written in it, and the microphone pressed.
const dictating = async (props: Partial<ComposerProps> = {}) => {
  Recognizer.made = []
  vi.stubGlobal('SpeechRecognition', Recognizer)
  const onSend = await render(props)
  button('Start voice typing')!.click()
  await expect.poll(() => button('Stop voice typing')).not.toBeNull()
  return { onSend, recognizer: Recognizer.made.at(-1)! }
}

it('has the microphone in place of Send until something is written, and Send once it is', async () => {
  vi.stubGlobal('SpeechRecognition', Recognizer)
  await render({})
  expect(button('Send')).toBeNull()
  expect(button('Start voice typing')).not.toBeNull()
  await type('Dear all,')
  await expect.poll(() => button('Start voice typing')).toBeNull()
  expect(button('Send')).toHaveProperty('disabled', false)
  // Written out again, it is back.
  await type('{Backspace>9/}')
  await expect.poll(() => button('Start voice typing')).not.toBeNull()
  expect(button('Send')).toBeNull()
})

it('writes what is heard in the draft as it is heard, and keeps it once the microphone is stopped', async () => {
  const { recognizer } = await dictating()
  expect(field()!.getAttribute('aria-readonly')).toBe('true')
  recognizer.hears([{ text: 'Book a room', final: true }, { text: ' for Tues' }])
  await expect.poll(words).toBe('Book a room for Tues')
  // The microphone stays to be stopped, though there is something to send.
  expect(button('Send')).toBeNull()
  button('Stop voice typing')!.click()
  expect(recognizer.calls).toEqual(['start', 'stop'])
  await expect.poll(() => button('Finish voice typing now')).not.toBeNull()
  recognizer.hears([{ text: 'Book a room', final: true }, { text: ' for Tuesday.', final: true }], 1)
  recognizer.dispatchEvent(new Event('end'))
  await expect.poll(words).toBe('Book a room for Tuesday.')
  expect(field()!.getAttribute('aria-readonly')).toBe('false')
  expect(button('Start voice typing')).toBeNull()
  expect(button('Send')).toHaveProperty('disabled', false)
  // Back in the draft, after what was kept, which is one change to undo.
  await expect.poll(focused).toBe('Message')
  await type(' Thanks')
  await expect.poll(words).toBe('Book a room for Tuesday. Thanks')
  await type('{Control>}z{/Control}')
  await expect.poll(words).toBe('Book a room for Tuesday.')
  await type('{Control>}z{/Control}')
  await expect.poll(words).toBe('')
})

it('takes back a guess the browser never settled on', async () => {
  const { recognizer } = await dictating()
  recognizer.hears([{ text: 'maybe' }])
  await expect.poll(words).toBe('maybe')
  // Silence.
  recognizer.dispatchEvent(new Event('end'))
  await expect.poll(words).toBe('')
  await expect.poll(() => button('Start voice typing')).not.toBeNull()
})

it('sends what is being said with Enter, and keeps it in a draft that did not go', async () => {
  let went = false
  const { onSend, recognizer } = await dictating({ onSend: async () => went })
  recognizer.hears([{ text: 'book a room' }])
  await expect.poll(words).toBe('book a room')
  field()!.focus()
  await type('{Enter}')
  await expect.poll(() => onSend.mock.calls).toEqual([['book a room', [], undefined, undefined]])
  await expect.poll(words).toBe('book a room')
  expect(recognizer.calls).toEqual(['start', 'abort'])
  went = true
  await type('{Enter}')
  await expect.poll(words).toBe('')
})

it('stops with Escape, keeping what was heard', async () => {
  const { recognizer } = await dictating()
  recognizer.hears([{ text: 'one' }])
  await expect.poll(words).toBe('one')
  field()!.focus()
  await type('{Escape}')
  expect(recognizer.calls).toEqual(['start', 'stop'])
  recognizer.hears([{ text: 'one.', final: true }])
  recognizer.dispatchEvent(new Event('end'))
  await expect.poll(words).toBe('one.')
})

it('says why voice typing stopped, keeping what was settled, until the draft is written in', async () => {
  const { recognizer } = await dictating()
  recognizer.hears([{ text: 'so far', final: true }, { text: ' and' }])
  await expect.poll(words).toBe('so far and')
  recognizer.dispatchEvent(Object.assign(new Event('error'), { error: 'not-allowed' }))
  await expect.poll(() => container.querySelector('[role="alert"]')?.textContent).toBe('Voice typing was blocked. Check the microphone permission in your browser.')
  await expect.poll(words).toBe('so far')
  expect(button('Send')).toHaveProperty('disabled', false)
  await type('!')
  await expect.poll(() => container.querySelector('[role="alert"]')).toBeNull()
  expect(words()).toBe('so far!')
})

it('has no microphone where the browser cannot keep what is said on the device', async () => {
  vi.stubGlobal('SpeechRecognition', undefined)
  // One that knows nothing of working on the device.
  vi.stubGlobal('webkitSpeechRecognition', class extends EventTarget {})
  await render({})
  expect(button('Start voice typing')).toBeNull()
  expect(button('Send')).not.toBeNull()
})

it('preserves a queued steer returned by Stop while dictation is active', async () => {
  const { recognizer } = await dictating({ stop: { waiting: ['Wait up'], onStop: () => Promise.resolve() } })
  recognizer.hears([{ text: 'maybe' }])
  await expect.poll(words).toBe('maybe')
  button('Stop')!.click()
  await expect.poll(words).toBe('Wait up maybe')
  // Further updates and ending without settled words keep the queued steer intact.
  recognizer.hears([{ text: 'maybe later' }])
  await expect.poll(words).toBe('Wait up maybe later')
  recognizer.dispatchEvent(new Event('end'))
  await expect.poll(words).toBe('Wait up')
})

it('keeps interim guesses out of the saved draft until settled or confirmed', async () => {
  const draftKey = 'test/dictation-kept'
  const { recognizer } = await dictating({ draftKey })
  recognizer.hears([{ text: 'just guessing' }])
  await expect.poll(words).toBe('just guessing')
  expect(readKeptDraft(draftKey)).toBeUndefined()
  recognizer.hears([{ text: 'Book a room', final: true }, { text: ' for Tues' }])
  await expect.poll(words).toBe('Book a room for Tues')
  expect(readKeptDraft(draftKey)).toEqual(['Book a room'])
  // Stopping explicitly accepts the guess and persists it.
  button('Stop voice typing')!.click()
  recognizer.dispatchEvent(new Event('end'))
  await expect.poll(() => readKeptDraft(draftKey)).toEqual(['Book a room for Tues'])
})

it('leaves focus alone when recognition ends on its own after the user moved away', async () => {
  const { recognizer } = await dictating()
  const outside = document.body.appendChild(document.createElement('button'))
  outside.setAttribute('aria-label', 'Outside')
  try {
    recognizer.hears([{ text: 'maybe' }])
    await expect.poll(words).toBe('maybe')
    outside.focus()
    expect(focused()).toBe('Outside')
    recognizer.dispatchEvent(new Event('end'))
    await expect.poll(words).toBe('')
    expect(focused()).toBe('Outside')

    // Settled words kept on automatic end leave external focus alone too.
    button('Start voice typing')!.click()
    await expect.poll(() => button('Stop voice typing')).not.toBeNull()
    const next = Recognizer.made.at(-1)!
    next.hears([{ text: 'settled words', final: true }])
    await expect.poll(words).toBe('settled words')
    outside.focus()
    expect(focused()).toBe('Outside')
    next.dispatchEvent(new Event('end'))
    await expect.poll(() => button('Send')).not.toBeNull()
    expect(words()).toBe('settled words')
    expect(focused()).toBe('Outside')
  } finally {
    outside.remove()
  }
})

it('says what the agent will see of what the viewer is looking at, which goes with the words and is no reason to send by itself', async () => {
  const onSend = await render({ viewing: cell })
  await expect.poll(seen).toBe('Q3 › cell B7')
  expect(pills()).toEqual([])
  expect(spoken()).toEqual([])
  // Nothing to send: Send is off, or the microphone is in its place where the browser can dictate.
  expect(button('Send')?.hasAttribute('disabled') ?? true).toBe(true)
  // Offered, not written: the focus stays where it was.
  expect(focused()).toBe('Message')
  await type('why is this so low?{Enter}')
  await expect.poll(() => onSend.mock.calls).toEqual([['why is this so low?', [], undefined, undefined, cell]])
  // It went with that message, and is not given to the next.
  await expect.poll(words).toBe('')
  await expect.poll(seen).toBeNull()
})

it('says what the agent will see to a screen reader with what the draft holds, and keeps a long spot clear of the way to take it off', async () => {
  container.style.width = '260px'
  await render({ viewing: { ...cell, spot: { anchor: 's9', label: 'Quarterly numbers for the whole of the northern region › B2' } } })
  const status = () => [...container.querySelectorAll('form [role="status"]')].map((each) => each.textContent).filter((text) => text?.startsWith('Agent sees'))
  await expect.poll(status).toEqual(['Agent sees Quarterly numbers for the whole of the northern region › B2, in Budget'])
  // And how to take it off from the draft, which is not how a pill is.
  expect((field()?.getAttribute('aria-describedby') ?? '').split(' ').map((id) => document.getElementById(id)?.textContent)).toEqual(['Backspace in an empty message takes off what the agent sees.'])
  const remove = container.querySelector<HTMLElement>('form [aria-label^="Don’t let the agent see"]')!
  const edge = remove.getBoundingClientRect().left
  for (const part of remove.previousElementSibling!.querySelectorAll('span')) expect(part.getBoundingClientRect().right).toBeLessThanOrEqual(edge + 0.5)
})

it('sends what the viewer is looking at with words that steer a working agent', async () => {
  const onSend = await render({ viewing: cell, stop: { waiting: [], onStop: () => false } })
  await expect.poll(seen).toBe('Q3 › cell B7')
  await type('and this one?{Enter}')
  await expect.poll(() => onSend.mock.calls).toEqual([['and this one?', [], undefined, undefined, cell]])
})

it('takes what the viewer is looking at off, and leaves it off until something else is offered', async () => {
  const onSend = await render({ viewing: budget })
  await userEvent.click(container.querySelector<HTMLElement>('form [aria-label^="Don’t let the agent see"]')!)
  await expect.poll(seen).toBeNull()
  // Said, as its line goes with its button; and the draft is where to carry on from.
  expect(spoken()).toEqual(['The agent won’t see Budget'])
  await expect.poll(focused).toBe('Message')
  // The same offer said again, as its gadget is renamed, does not bring it back.
  root.render(<Composer onSend={onSend} viewing={{ ...budget, title: 'Budget 2027' }} />)
  await type('tidy this up')
  await expect.poll(words).toBe('tidy this up')
  await expect.poll(seen).toBeNull()
  await type('{Enter}')
  await expect.poll(() => onSend.mock.calls).toEqual([['tidy this up', [], undefined, undefined]])
  // Another is: the viewer has moved to a spot.
  root.render(<Composer onSend={onSend} viewing={cell} />)
  await expect.poll(seen).toBe('Q3 › cell B7')
})

it('takes what the viewer is looking at off with Backspace in an empty draft, and not while there is anything to delete', async () => {
  await render({ viewing: cell })
  // Held to clear the draft, it stops there.
  await type('ab{Backspace>4/}')
  await expect.poll(words).toBe('')
  expect(seen()).toBe('Q3 › cell B7')
  // A space is something to delete first, and a Backspace an IME is given is the IME's.
  await type(' {Backspace}')
  await expect.poll(() => field()?.textContent?.replaceAll('\u200b', '')).toBe('')
  field()!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Backspace', isComposing: true, bubbles: true, cancelable: true }))
  expect(seen()).toBe('Q3 › cell B7')
  await type('{Backspace}')
  await expect.poll(seen).toBeNull()
  expect(spoken()).toEqual(['The agent won’t see Q3 › cell B7, in Budget'])
})

it('says what the viewer is looking at as it is said now, and nothing when nothing is', async () => {
  const onSend = await render({ viewing: budget })
  await type('about this')
  await expect.poll(seen).toBe('Budget')
  root.render(<Composer onSend={onSend} viewing={{ ...budget, spot: cell.spot }} />)
  await expect.poll(seen).toBe('Q3 › cell B7')
  expect(words()).toBe('about this')
  root.render(<Composer onSend={onSend} />)
  await expect.poll(seen).toBeNull()
  expect(focused()).toBe('Message')
})

it('leaves what the viewer is looking at out of a draft that goes with a skill, and has it back with the skill gone', async () => {
  const onSend = await render({ commands: [brief], viewing: cell })
  await expect.poll(seen).toBe('Q3 › cell B7')
  await type('/')
  await expect.poll(focused).toBe('Search what to add')
  await type('meeting{Enter}')
  await expect.poll(pills).toEqual(['Meeting Brief'])
  await expect.poll(seen).toBeNull()
  await type('for Tuesday{Enter}')
  await expect.poll(() => onSend.mock.calls).toEqual([['for Tuesday', [], brief, undefined]])
  await expect.poll(seen).toBe('Q3 › cell B7')
})

it('keeps nothing of what the viewer is looking at with a draft', async () => {
  await render({ draftKey: 'ada/chat/w/9', viewing: cell })
  await expect.poll(seen).toBe('Q3 › cell B7')
  expect(readKeptDraft('ada/chat/w/9')).toBeUndefined()
  await type('why is this so low?')
  await expect.poll(() => readKeptDraft('ada/chat/w/9')).toEqual(['why is this so low?'])
})
