import { afterEach, describe, expect, it } from 'vitest'
import { onceNoUnsentWork, unsentWork } from '@/hooks/unsentWork'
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
    // What is on its way is there for a composer shown meanwhile to wait on.
    expect(drafts.sendingOf('r-1')?.draft).toEqual({ text: 'First reply', visibility: 'public' })
    drafts.keep('r-1', { text: 'A different reply', visibility: 'admins' })
    settle({ sent: true })
    expect(drafts.of('r-1')).toEqual({ text: 'A different reply', visibility: 'admins' })
    expect(drafts.sendingOf('r-1')).toBeUndefined()
  })

  it('makes what was not sent the draft again, unless another was written since', async () => {
    drafts.keep('r-1', { text: 'First reply', visibility: 'public' })
    const failing = drafts.sending('r-1', { text: 'First reply', visibility: 'public' })
    const ended = drafts.sendingOf('r-1')!.settled
    failing({ sent: false, problem: 'The thread is full.' })
    // With why, for a composer that was not there to see it fail, and for one that waited on it.
    expect(drafts.of('r-1')).toEqual({ text: 'First reply', visibility: 'public', problem: 'The thread is full.' })
    await expect(ended).resolves.toEqual({ sent: false, problem: 'The thread is full.' })

    const settle = drafts.sending('r-1', { text: 'First reply', visibility: 'public' })
    drafts.keep('r-1', { text: 'A different reply', visibility: 'admins' })
    settle({ sent: false })
    expect(drafts.of('r-1')).toEqual({ text: 'A different reply', visibility: 'admins' })
    drafts.clear()
    expect(unsentWork.has()).toBe(false)
  })

  it('restores nothing, and holds nothing, for a send that fails after they were all dropped', () => {
    drafts.keep('r-1', { text: 'First reply', visibility: 'public' })
    const settle = drafts.sending('r-1', { text: 'First reply', visibility: 'public' })
    // The admin area is left while it is on its way.
    drafts.clear()
    expect(unsentWork.has()).toBe(true)
    settle({ sent: false, problem: 'The connection was lost.' })
    expect(drafts.of('r-1')).toBeUndefined()
    expect(unsentWork.has()).toBe(false)
  })

  it('is never without a hold from a draft being written to its send failing, so that nothing waiting for none goes meanwhile', () => {
    drafts.keep('r-1', { text: 'First reply', visibility: 'public' })
    let reloaded = false
    const stop = onceNoUnsentWork(() => { reloaded = true })
    const settle = drafts.sending('r-1', { text: 'First reply', visibility: 'public' })
    expect(reloaded).toBe(false)
    settle({ sent: false, problem: 'The thread is full.' })
    expect(reloaded).toBe(false)
    expect(drafts.of('r-1')?.text).toBe('First reply')
    stop()
  })

  it('makes what was written while a public reply was sent a note for the admins again once it is sent', () => {
    drafts.keep('r-1', { text: 'First reply', visibility: 'public' })
    const settle = drafts.sending('r-1', { text: 'First reply', visibility: 'public' })
    // A follow-up typed meanwhile, in a composer that is gone by the time the reply is added.
    drafts.keep('r-1', { text: 'One more thing', visibility: 'public' })
    settle({ sent: true })
    expect(drafts.of('r-1')).toEqual({ text: 'One more thing', visibility: 'admins' })
  })
})
