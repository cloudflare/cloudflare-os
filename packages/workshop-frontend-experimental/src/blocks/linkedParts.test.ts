import { describe, expect, it } from 'vitest'
import { linkedParts, sameThing } from './linkedParts'
import type { UserMessagePart } from './UserMessage'

const SLIDE = 'https://docs.google.com/presentation/d/1bT9xK2mQv7LwZ4hN8sYcR3pJ6uA5eD0fGiHoXnMkPqW/edit?slide=id.p3#slide=id.p3'
const FILE = 'https://drive.google.com/file/d/1bT9xK2mQv7LwZ4hN8sYcR3pJ6uA5eD0fGiHoXnMkPqW/view'
const OTHER = 'https://drive.google.com/file/d/1zzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzz/view'

const text = (words: string): UserMessagePart => ({ type: 'text', text: words })
const capsule = (title: string, url?: string): UserMessagePart => ({ type: 'capsule', title, url, snippet: 'Read and write' })

const calendar = (id: string, more = '') => `https://calendar.google.com/calendar/u/0/r?cid=${id}${more}`

describe('sameThing', () => {
  it('knows a place whatever is asked of it there', () => {
    expect(sameThing('https://www.example.com/a/b/?tab=1#top', 'https://example.com/a/b')).toBe(true)
    expect(sameThing('https://example.com/a/b', 'https://example.com/a')).toBe(false)
    expect(sameThing('https://example.com/a', 'https://example.org/a')).toBe(false)
  })

  it('tells apart two things one place names differently, as two calendars are', () => {
    expect(sameThing(calendar('team'), calendar('holidays'))).toBe(false)
    expect(sameThing(calendar('team'), calendar('team', '&pli=1'))).toBe(true)
    // A file is still the one its id names, whatever tab of it each address asks for.
    expect(sameThing(`${SLIDE.split('?')[0]}?tab=t.0`, `${SLIDE.split('?')[0]}?tab=t.1`)).toBe(true)
  })

  it('knows a file by its id, in the editor it opens in and in Drive', () => {
    expect(sameThing(SLIDE, FILE)).toBe(true)
    expect(sameThing(SLIDE, OTHER)).toBe(false)
    // Not across sites, where the same letters name something else.
    expect(sameThing(SLIDE, FILE.replace('drive.google.com', 'drive.example.com'))).toBe(false)
  })

  it('takes no long step two addresses share for an id, such as the organization two repositories are in', () => {
    expect(sameThing('https://github.com/example-long-org-name/first', 'https://github.com/example-long-org-name/second')).toBe(false)
    expect(sameThing('https://drive.google.com/drive/folders/1bT9xK2mQv7LwZ4hN8sYcR3pJ6uA5eD0f', 'https://drive.google.com/drive/u/0/folders/1bT9xK2mQv7LwZ4hN8sYcR3pJ6uA5eD0f')).toBe(true)
  })

  it('knows a Google Chat conversation or thread however its link was copied', () => {
    // A connection says `room` and stops at the thread; a link copied from a message says which message, and `dm` in one.
    expect(sameThing('https://chat.google.com/room/AAAA1234/TTT/MMM?cls=10', 'https://chat.google.com/room/AAAA1234/TTT')).toBe(true)
    expect(sameThing('https://chat.google.com/dm/AAAA1234/TTT/TTT?cls=10', 'https://chat.google.com/room/AAAA1234/TTT')).toBe(true)
    expect(sameThing('https://chat.google.com/dm/AAAA1234?cls=11', 'https://chat.google.com/room/AAAA1234')).toBe(true)
    // Not another thread, nor the conversation a thread is in.
    expect(sameThing('https://chat.google.com/room/AAAA1234/TTT/MMM', 'https://chat.google.com/room/AAAA1234/UUU')).toBe(false)
    expect(sameThing('https://chat.google.com/room/AAAA1234/TTT', 'https://chat.google.com/room/AAAA1234')).toBe(false)
    expect(sameThing('https://chat.google.com/room/AAAA1234', 'https://chat.google.com/room/BBBB5678')).toBe(false)
  })

  it('knows nothing of what is not an address', () => {
    expect(sameThing('Photo album', 'Photo album')).toBe(false)
  })
})

describe('linkedParts', () => {
  it('draws each link in the words as a pill of its own', () => {
    expect(linkedParts([text('Compare https://www.cloudflare.com/plans/ with ours.')])).toEqual([
      text('Compare '), { type: 'link', url: 'https://www.cloudflare.com/plans/' }, text(' with ours.'),
    ])
  })

  it('draws a link and the connection made of it once, by its name, where the link was written', () => {
    expect(linkedParts([text(`remove slide 3 here: ${SLIDE} `), capsule('Photo album', FILE)])).toEqual([
      text('remove slide 3 here: '), { ...capsule('Photo album'), url: SLIDE },
    ])
  })

  it('draws a link to a message in a chat and the thread connected for it once', () => {
    const message = 'https://chat.google.com/room/AAAA1234/TTT/MMM?cls=10'
    expect(linkedParts([text(`summarize ${message} `), capsule('Launch plans: are we ready?', 'https://chat.google.com/room/AAAA1234/TTT')])).toEqual([
      text('summarize '), { ...capsule('Launch plans: are we ready?'), url: message },
    ])
  })

  it('says which is which where the words name two', () => {
    expect(linkedParts([text(`Compare ${OTHER} with ${SLIDE} `), capsule('Photo album', FILE), text(' '), capsule('Budget', OTHER)])).toEqual([
      text('Compare '), { ...capsule('Budget'), url: OTHER }, text(' with '), { ...capsule('Photo album'), url: SLIDE },
    ])
  })

  it('names each of two calendars by its own name', () => {
    const [team, holidays] = [calendar('team'), calendar('holidays')]
    expect(linkedParts([text(`Compare ${team} with ${holidays} `), capsule('Team', team), text(' '), capsule('Holidays', holidays)])).toEqual([
      text('Compare '), capsule('Team', team), text(' with '), capsule('Holidays', holidays),
    ])
  })

  it('leaves a connection that no link in the words is, and a link that is no connection', () => {
    const parts = [text(`See ${SLIDE} `), capsule('Budget', OTHER), text(' '), capsule('Platform board')]
    expect(linkedParts(parts)).toEqual([text('See '), { type: 'link', url: SLIDE }, text(' '), ...parts.slice(1)])
  })
})
