import { afterEach, describe, expect, it } from 'vitest'
import { unsentWork } from '@/hooks/unsentWork'
import { createReportDrafts } from './reportDrafts'

describe('createReportDrafts', () => {
  const drafts = createReportDrafts()
  afterEach(() => drafts.clear())

  it('keeps each report’s draft apart, with who it is for', () => {
    drafts.keep('r-1', { text: 'Which sheet?', visibility: 'public' })
    drafts.keep('r-2', { text: 'Same as T-142', visibility: 'admins' })
    expect(drafts.of('r-1')).toEqual({ text: 'Which sheet?', visibility: 'public' })
    expect(drafts.of('r-2')).toEqual({ text: 'Same as T-142', visibility: 'admins' })
    expect(drafts.of('r-3')).toBeUndefined()
  })

  it('drops a draft once nothing is written in it', () => {
    drafts.keep('r-1', { text: 'Which sheet?', visibility: 'public' })
    drafts.keep('r-1', { text: '  ', visibility: 'public' })
    expect(drafts.of('r-1')).toBeUndefined()
  })

  it('holds the page’s work as unsent for as long as it keeps a draft', () => {
    expect(unsentWork.has()).toBe(false)
    drafts.keep('r-1', { text: 'Which', visibility: 'admins' })
    drafts.keep('r-1', { text: 'Which sheet?', visibility: 'admins' })
    drafts.keep('r-2', { text: 'A note', visibility: 'admins' })
    expect(unsentWork.has()).toBe(true)
    drafts.keep('r-1', { text: '', visibility: 'admins' })
    expect(unsentWork.has()).toBe(true)
    drafts.clear()
    expect(unsentWork.has()).toBe(false)
  })
})
