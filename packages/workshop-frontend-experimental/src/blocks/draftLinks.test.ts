import { describe, expect, it } from 'vitest'
import { linkEndedAt, linksIn, splitLinks } from './draftLinks'

describe('linksIn', () => {
  it('finds each link once, without what ends it in prose', () => {
    expect(linksIn('See https://a.example/x, then (https://b.example/y). And https://a.example/x again.'))
      .toEqual(['https://a.example/x', 'https://b.example/y'])
    expect(linksIn('nothing here, nor http://plain.example')).toEqual([])
  })

  it('keeps the parentheses a link opens itself, and leaves out those that wrap it', () => {
    expect(linksIn('See https://en.wikipedia.org/wiki/Mercury_(planet).')).toEqual(['https://en.wikipedia.org/wiki/Mercury_(planet)'])
    expect(linksIn('(see https://en.wikipedia.org/wiki/Mercury_(planet))')).toEqual(['https://en.wikipedia.org/wiki/Mercury_(planet)'])
    expect(linksIn('(https://a.example/x)https://b.example/y')).toEqual(['https://a.example/x', 'https://b.example/y'])
  })
})

const typed = (text: string) => linkEndedAt(text, text.length)

describe('linkEndedAt', () => {
  it('is the link a space or a new line was just typed after', () => {
    expect(typed('Look at https://a.example/x ')).toBe('https://a.example/x')
    expect(typed('https://a.example/x\n')).toBe('https://a.example/x')
    expect(typed('Is it https://a.example/x? ')).toBe('https://a.example/x')
  })

  it('is the whole of a link with parentheses in it, as the message it is sent in draws it', () => {
    expect(typed('Read https://en.wikipedia.org/wiki/Mercury_(planet) ')).toBe('https://en.wikipedia.org/wiki/Mercury_(planet)')
    expect(typed('(https://a.example/x) ')).toBe('https://a.example/x')
  })

  it('is nothing while a link is being typed, or where a word that is not one ended', () => {
    expect(typed('Look at https://a.example/x')).toBeUndefined()
    expect(typed('https://a.example/x and ')).toBeUndefined()
    expect(typed('https:// ')).toBeUndefined()
    expect(linkEndedAt('https://a.example/x  more', 20)).toBe('https://a.example/x')
  })
})

describe('splitLinks', () => {
  it('is the words with each link apart from them, in order', () => {
    expect(splitLinks('see https://www.google.com, then https://a.example/x')).toEqual([{ text: 'see ' }, { url: 'https://www.google.com' }, { text: ', then ' }, { url: 'https://a.example/x' }])
    expect(splitLinks('no links here')).toEqual([{ text: 'no links here' }])
  })

  it('draws a link with parentheses in it whole, apart from those around it', () => {
    expect(splitLinks('(see https://en.wikipedia.org/wiki/Mercury_(planet))')).toEqual([{ text: '(see ' }, { url: 'https://en.wikipedia.org/wiki/Mercury_(planet)' }, { text: ')' }])
  })
})
