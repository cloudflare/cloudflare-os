import { describe, expect, it } from 'vitest'
import { linkedParts, sameThing } from './linkedParts'
import type { UserMessagePart } from './UserMessage'

const SLIDE = 'https://docs.google.com/presentation/d/1bT9xK2mQv7LwZ4hN8sYcR3pJ6uA5eD0fGiHoXnMkPqW/edit?slide=id.p3#slide=id.p3'
const FILE = 'https://drive.google.com/file/d/1bT9xK2mQv7LwZ4hN8sYcR3pJ6uA5eD0fGiHoXnMkPqW/view'
const OTHER = 'https://drive.google.com/file/d/1zzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzz/view'

const text = (words: string): UserMessagePart => ({ type: 'text', text: words })
const capsule = (title: string, url?: string): UserMessagePart => ({ type: 'capsule', title, url, snippet: 'Read and write' })

describe('sameThing', () => {
  it('knows a place whatever is asked of it there', () => {
    expect(sameThing('https://www.example.com/a/b/?tab=1#top', 'https://example.com/a/b')).toBe(true)
    expect(sameThing('https://example.com/a/b', 'https://example.com/a')).toBe(false)
    expect(sameThing('https://example.com/a', 'https://example.org/a')).toBe(false)
  })

  it('knows a file by its id, in the editor it opens in and in Drive', () => {
    expect(sameThing(SLIDE, FILE)).toBe(true)
    expect(sameThing(SLIDE, OTHER)).toBe(false)
    // Not across sites, where the same letters name something else.
    expect(sameThing(SLIDE, FILE.replace('drive.google.com', 'drive.example.com'))).toBe(false)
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

  it('says which is which where the words name two', () => {
    expect(linkedParts([text(`Compare ${OTHER} with ${SLIDE} `), capsule('Photo album', FILE), text(' '), capsule('Budget', OTHER)])).toEqual([
      text('Compare '), { ...capsule('Budget'), url: OTHER }, text(' with '), { ...capsule('Photo album'), url: SLIDE },
    ])
  })

  it('leaves a connection that no link in the words is, and a link that is no connection', () => {
    const parts = [text(`See ${SLIDE} `), capsule('Budget', OTHER), text(' '), capsule('Platform board')]
    expect(linkedParts(parts)).toEqual([text('See '), { type: 'link', url: SLIDE }, text(' '), ...parts.slice(1)])
  })
})
