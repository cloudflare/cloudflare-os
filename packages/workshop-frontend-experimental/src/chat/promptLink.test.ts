import { describe, expect, it } from 'vitest'
import { defaultParseSearch } from '@tanstack/react-router'
import { MAX_APP_PROMPT_LENGTH } from '@/gatekeeperApps/appNavigation'
import { promptFromSearch } from './promptLink'

// As the router reads an address's `?prompt=`.
const linked = (search: string) => promptFromSearch((defaultParseSearch(search) as Record<string, unknown>).prompt)

describe('promptFromSearch', () => {
  it('takes the words a prompt link carries', () => {
    expect(linked('?prompt=Create%20a%20daily%20brief.')).toBe('Create a daily brief.')
    expect(linked('?prompt=Plan+the+offsite')).toBe('Plan the offsite')
    expect(promptFromSearch('  Summarise this week  ')).toBe('Summarise this week')
  })

  it('takes words the router reads as something else for what they spell', () => {
    expect(linked('?prompt=42')).toBe('42')
    expect(linked('?prompt=true')).toBe('true')
  })

  it('takes nothing that is not words, or is more than a chat is started with', () => {
    expect(linked('')).toBeUndefined()
    expect(linked('?prompt=')).toBeUndefined()
    expect(promptFromSearch('   ')).toBeUndefined()
    expect(promptFromSearch(['a', 'b'])).toBeUndefined()
    expect(promptFromSearch({ text: 'hello' })).toBeUndefined()
    expect(promptFromSearch('x'.repeat(MAX_APP_PROMPT_LENGTH))).toHaveLength(MAX_APP_PROMPT_LENGTH)
    expect(promptFromSearch('x'.repeat(MAX_APP_PROMPT_LENGTH + 1))).toBeUndefined()
  })
})
