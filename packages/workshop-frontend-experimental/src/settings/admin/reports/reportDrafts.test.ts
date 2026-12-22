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

  it('takes what is being sent out of the draft, and leaves what was written since when it is sent', () => {
    drafts.keep('r-1', { text: 'First reply', visibility: 'public' })
    const settle = drafts.sending('r-1', { text: 'First reply', visibility: 'public' })
    // Not a draft to start from while it is on its way, and unsent work until it settles.
    expect(drafts.of('r-1')).toBeUndefined()
    expect(unsentWork.has()).toBe(true)
    drafts.keep('r-1', { text: 'A different reply', visibility: 'admins' })
    settle(true)
    expect(drafts.of('r-1')).toEqual({ text: 'A different reply', visibility: 'admins' })
  })

  it('makes what was not sent the draft again, unless another was written since', () => {
    drafts.keep('r-1', { text: 'First reply', visibility: 'public' })
    drafts.sending('r-1', { text: 'First reply', visibility: 'public' })(false)
    expect(drafts.of('r-1')).toEqual({ text: 'First reply', visibility: 'public' })

    const settle = drafts.sending('r-1', { text: 'First reply', visibility: 'public' })
    drafts.keep('r-1', { text: 'A different reply', visibility: 'admins' })
    settle(false)
    expect(drafts.of('r-1')).toEqual({ text: 'A different reply', visibility: 'admins' })
    drafts.clear()
    expect(unsentWork.has()).toBe(false)
  })
})
