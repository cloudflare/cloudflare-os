import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { readKeptDraft, resumeKeptDrafts, writeKeptDraft } from '@/prefs/keptDrafts'
import { signOut } from './signOut'

// Whether a gadget's code is unsaved, which is what has the browser ask before the page goes.
const code = vi.hoisted(() => ({ any: false }))
vi.mock('@/gadgets/codeDrafts', () => ({ codeDrafts: code }))
vi.mock('@/notifications/browserPush', () => ({ browserPushSupport: () => 'unsupported', disableBrowserPush: async () => {} }))
vi.mock('./serverConfig', () => ({ readServerConfig: () => undefined }))

let store: Map<string, string>
let page: EventTarget & { location: { assign: (href: string) => void } }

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
  page = Object.assign(new EventTarget(), { location: { assign: vi.fn<(href: string) => void>() } })
  vi.stubGlobal('window', page)
  code.any = false
})

afterEach(() => {
  resumeKeptDrafts()
  vi.unstubAllGlobals()
})

describe('signOut', () => {
  it('forgets the token and the drafts, keeps none from a page that is sure to go, and starts over', async () => {
    store.set('authToken', 'secret')
    writeKeptDraft('ada/new', ['hello'])
    await signOut()
    expect(store.size).toBe(0)
    expect(page.location.assign).toHaveBeenCalledWith('/')
    // In the moments before the page goes: whatever a composer on it would keep.
    page.dispatchEvent(new Event('beforeunload'))
    expect(writeKeptDraft('ada/new', ['hello again'])).toBeUndefined()
    expect(store.size).toBe(0)
  })

  it('keeps what is written in a page the browser asks about before it goes, though the code was only changed after signing out began', async () => {
    await signOut()
    expect(writeKeptDraft('ada/new', ['too soon'])).toBeUndefined()
    // A gadget's code is changed while signing out waits, and another tab keeps a draft of its own.
    code.any = true
    store.set('workshop-app:draft:ada/chat/w/4', JSON.stringify({ at: 9, by: 'another-tab', draft: ['a new session'] }))
    // So the browser asks, and is told to stay: nothing more is forgotten, and what is written is kept.
    page.dispatchEvent(new Event('beforeunload'))
    expect(readKeptDraft('ada/chat/w/4')).toEqual(['a new session'])
    expect(writeKeptDraft('ada/new', ['still here'], 3)).toBe(3)
    expect(readKeptDraft('ada/new')).toEqual(['still here'])
  })
})
