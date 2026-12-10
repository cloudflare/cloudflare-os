import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { chatDraftKey, endKeptDrafts, forgetKeptDraftIf, forgetKeptDrafts, keptDraftIsOwn, keptDraftRevision, MAX_KEPT_DRAFT_LENGTH, MAX_KEPT_DRAFTS, newChatDraftKey, readKeptDraft, writeKeptDraft } from './keptDrafts'

let store: Map<string, string>

beforeEach(() => {
  store = new Map()
  vi.stubGlobal('localStorage', {
    get length() {
      return store.size
    },
    key: (index: number) => [...store.keys()][index] ?? null,
    getItem: (key: string) => store.get(key) ?? null,
    setItem: (key: string, value: string) => void store.set(key, value),
    removeItem: (key: string) => void store.delete(key),
  })
})

afterEach(() => vi.unstubAllGlobals())

describe('kept drafts', () => {
  it('has a draft back as it was kept, each under its own key', () => {
    writeKeptDraft('ada/new', ['hello'])
    writeKeptDraft('ada/chat/w/4', ['there'])
    expect(readKeptDraft('ada/new')).toEqual(['hello'])
    expect(readKeptDraft('ada/chat/w/4')).toEqual(['there'])
    expect(readKeptDraft('ada/chat/w/5')).toBeUndefined()
    expect([...store.keys()]).toEqual(['workshop-app:draft:ada/new', 'workshop-app:draft:ada/chat/w/4'])
  })

  it('keeps each writer’s apart, by the chat or for one still to start', () => {
    expect(chatDraftKey('ada', 'w', 4)).not.toBe(chatDraftKey('grace', 'w', 4))
    expect(chatDraftKey('ada', 'w', 4)).not.toBe(chatDraftKey('ada', 'w', 5))
    expect(newChatDraftKey('ada')).not.toBe(newChatDraftKey('grace'))
  })

  it('keeps nothing once the draft has gone', () => {
    writeKeptDraft('ada/new', ['hello'])
    writeKeptDraft('ada/new', undefined)
    expect(readKeptDraft('ada/new')).toBeUndefined()
    expect(store.size).toBe(0)
  })

  it('does not keep one that is too long, nor what was kept of it before', () => {
    writeKeptDraft('ada/new', ['short'])
    writeKeptDraft('ada/new', ['x'.repeat(MAX_KEPT_DRAFT_LENGTH)])
    expect(readKeptDraft('ada/new')).toBeUndefined()
  })

  it('lets go of those kept longest ago once there are too many', () => {
    for (let index = 0; index < MAX_KEPT_DRAFTS; index++) writeKeptDraft(`ada/chat/w/${index}`, [`draft ${index}`], index + 1)
    // Written again, so it is no longer the oldest.
    writeKeptDraft('ada/chat/w/0', ['draft 0, again'], 100)
    writeKeptDraft('ada/new', ['one more'], 101)
    expect(store.size).toBe(MAX_KEPT_DRAFTS)
    expect(readKeptDraft('ada/chat/w/1')).toBeUndefined()
    expect(readKeptDraft('ada/chat/w/0')).toEqual(['draft 0, again'])
    expect(readKeptDraft('ada/new')).toEqual(['one more'])
  })

  it('reads what it did not write as nothing, and lets go of it first', () => {
    store.set('workshop-app:draft:ada/new', 'not json')
    store.set('workshop-app:draft:ada/chat/w/1', JSON.stringify({ draft: ['no time'] }))
    expect(readKeptDraft('ada/new')).toBeUndefined()
    expect(readKeptDraft('ada/chat/w/1')).toBeUndefined()
    for (let index = 0; index < MAX_KEPT_DRAFTS - 1; index++) writeKeptDraft(`grace/chat/w/${index}`, ['kept'], index + 1)
    expect(store.has('workshop-app:draft:ada/new')).toBe(false)
    expect(store.size).toBe(MAX_KEPT_DRAFTS)
  })

  it('forgets a draft only while it is still the keeping that was read or made', () => {
    const first = writeKeptDraft('ada/new', ['the first message'], 1)
    expect(first).toBe(1)
    expect(keptDraftRevision('ada/new')).toBe(first)
    // Another tab has kept a newer one under the same key since.
    const second = writeKeptDraft('ada/new', ['a second thought'], 2)
    forgetKeptDraftIf('ada/new', first)
    expect(readKeptDraft('ada/new')).toEqual(['a second thought'])
    // Whoever kept nothing has nothing to forget, whatever is there.
    forgetKeptDraftIf('ada/new', undefined)
    expect(readKeptDraft('ada/new')).toEqual(['a second thought'])
    forgetKeptDraftIf('ada/new', second)
    expect(readKeptDraft('ada/new')).toBeUndefined()
    expect(keptDraftRevision('ada/new')).toBeUndefined()
  })

  it('tells a draft this page kept, or none, from one another tab has kept since', () => {
    expect(keptDraftIsOwn('ada/new')).toBe(true)
    writeKeptDraft('ada/new', ['the first message'])
    expect(keptDraftIsOwn('ada/new')).toBe(true)
    // As another tab keeps one: under the same key, by its own name.
    localStorage.setItem('workshop-app:draft:ada/new', JSON.stringify({ at: 9, by: 'another-tab', draft: ['a second thought'] }))
    expect(keptDraftIsOwn('ada/new')).toBe(false)
    expect(readKeptDraft('ada/new')).toEqual(['a second thought'])
  })

  it('says which keeping it made, and none where it kept nothing', () => {
    expect(writeKeptDraft('ada/new', ['words'], 5)).toBe(5)
    expect(writeKeptDraft('ada/new', undefined, 6)).toBeUndefined()
    expect(writeKeptDraft('ada/new', ['x'.repeat(MAX_KEPT_DRAFT_LENGTH)], 7)).toBeUndefined()
  })

  it('forgets every draft, and nothing else that is kept', () => {
    store.set('workshop-app:theme', '"dark"')
    writeKeptDraft('ada/new', ['hello'])
    writeKeptDraft('grace/new', ['there'])
    forgetKeptDrafts()
    expect([...store.keys()]).toEqual(['workshop-app:theme'])
  })

  it('forgets every draft as signing out begins, and as the page goes, those it has kept since', () => {
    const page = new EventTarget()
    vi.stubGlobal('window', page)
    writeKeptDraft('ada/new', ['hello'])
    // Another tab's, kept before the sign-out: every draft on the device goes with it.
    localStorage.setItem('workshop-app:draft:ada/chat/w/1', JSON.stringify({ at: 1, by: 'another-tab', draft: ['theirs'] }))
    endKeptDrafts()
    expect(store.size).toBe(0)
    // As a composer given back a message that did not go keeps it, in the moments before the page goes.
    writeKeptDraft('ada/new', ['hello again'])
    expect(readKeptDraft('ada/new')).toEqual(['hello again'])
    // The page stayed, and another tab has signed in again and kept a draft of its own since.
    localStorage.setItem('workshop-app:draft:ada/chat/w/4', JSON.stringify({ at: 9, by: 'another-tab', draft: ['a new session'] }))
    page.dispatchEvent(new Event('pagehide'))
    expect(readKeptDraft('ada/new')).toBeUndefined()
    expect(readKeptDraft('ada/chat/w/4')).toEqual(['a new session'])
  })

  it('goes on keeping what is written in a page that stays after all', () => {
    vi.stubGlobal('window', new EventTarget())
    endKeptDrafts()
    // The browser asked before leaving, and was told to stay.
    expect(writeKeptDraft('ada/new', ['still here'], 3)).toBe(3)
    expect(readKeptDraft('ada/new')).toEqual(['still here'])
  })

  it('keeps nothing where there is no storage', () => {
    vi.stubGlobal('localStorage', undefined)
    expect(() => writeKeptDraft('ada/new', ['hello'])).not.toThrow()
    expect(readKeptDraft('ada/new')).toBeUndefined()
    expect(() => forgetKeptDrafts()).not.toThrow()
  })
})
