import { parseSearchWith } from '@tanstack/react-router'
import { describe, expect, it } from 'vitest'
import { validateSpotParam } from '@/aside/asideItems'
import { asRouted, stringifyRoutedSearch } from './routedSearch'

// As the router reads an address.
const read = parseSearchWith(JSON.parse)

describe('the address’s search, as it is written', () => {
  it('writes strings bare, which are read back as what they look like', () => {
    expect(stringifyRoutedSearch({ open: '12', chat: 4, tab: 'library' })).toBe('?open=12&chat=4&tab=library')
    expect(read('?open=12&chat=4&tab=library')).toEqual({ open: 12, chat: 4, tab: 'library' })
  })

  it('has a spot back as the string its gadget gave, whatever it looks like', () => {
    expect(stringifyRoutedSearch({ open: '7', at: '42' })).toBe('?open=7&at=%2242%22')
    for (const anchor of ['42', 'true', 'null', '4.0', '-1', ' 9', '"quoted"', '{"sheet":"q3"}', '[1]', 'cell/B7', 'sheet q3', '']) {
      const search: Record<string, unknown> = read(stringifyRoutedSearch({ open: '7', at: anchor }))
      expect(validateSpotParam(search.at)).toBe(anchor)
    }
  })

  it('leaves out a spot that is not given', () => {
    expect(stringifyRoutedSearch({ open: '7', at: undefined })).toBe('?open=7')
  })

  it('quotes only what would be read back as something else', () => {
    expect(asRouted('42')).toBe('"42"')
    expect(asRouted('cell/B7')).toBe('cell/B7')
  })

  it('preserves numeric or JSON-like search queries in q as strings', () => {
    expect(stringifyRoutedSearch({ tab: 'automations', q: '2026' })).toBe('?tab=automations&q=%222026%22')
    for (const query of ['2026', 'true', 'null', '007', 'budget']) {
      const search: Record<string, unknown> = read(stringifyRoutedSearch({ tab: 'apps', q: query }))
      expect(search.q).toBe(query)
    }
  })

  it('has an account’s id back as the string it is, though it reads as a truth value, null or a number', () => {
    for (const user of ['true', 'null', '42', 'ada@example.com']) {
      const written = stringifyRoutedSearch({ section: 'directory', user })
      expect(read(written)).toEqual({ section: 'directory', user })
    }
  })
})
