// @vitest-environment jsdom
/* eslint-disable react/react-in-jsx-scope */
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createFeedbackReportError, FEEDBACK_REPORT_ERROR_CODES, type AdminFeedbackReport } from '@gadgets/workshop-shared/api'
import type { AdminCapability } from '../AdminContext'
import { reasonKey } from './inspectTarget'
import { reportIsAbout, useOpenedFromReport } from './useOpenedFromReport'

const testGlobal = globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }
testGlobal.IS_REACT_ACT_ENVIRONMENT = true

const report = (id: string): AdminFeedbackReport => ({
  id, text: 'The quarterly chart is blank', status: 'new', filedAt: new Date('2026-12-17T15:20:00Z'), updatedAt: new Date('2026-12-17T15:20:00Z'),
  reporter: { id: 'rita@example.test', name: 'Rita Reporter' }, context: { workspaceId: 'ws-quarterly' }, images: [], links: [],
})

describe('reportIsAbout', () => {
  it('is a way into its reporter’s account and the workspace it names, and into no other', () => {
    expect(reportIsAbout(report('r-1'), { user: 'rita@example.test' })).toBe(true)
    expect(reportIsAbout(report('r-1'), { workspace: 'ws-quarterly' })).toBe(true)
    expect(reportIsAbout(report('r-1'), { user: 'tomas@example.test' })).toBe(false)
    expect(reportIsAbout(report('r-1'), { workspace: 'ws-roadmap' })).toBe(false)
    // One filed outside a workspace names none.
    expect(reportIsAbout({ ...report('r-1'), context: {} }, { workspace: 'ws-quarterly' })).toBe(false)
  })
})

describe('reasonKey', () => {
  it('keeps the reason for a target opened from a report apart from the one it was opened for before', () => {
    expect(reasonKey({ workspace: 'ws-1' })).toBe('workspace:ws-1')
    expect(reasonKey({ workspace: 'ws-1' }, 'r-1')).not.toBe(reasonKey({ workspace: 'ws-1' }))
    expect(reasonKey({ workspace: 'ws-1' }, 'r-1')).not.toBe(reasonKey({ workspace: 'ws-1' }, 'r-2'))
  })
})

describe('useOpenedFromReport', () => {
  let root: Root | undefined
  afterEach(async () => {
    await act(async () => root?.unmount())
    root = undefined
  })

  const render = async (admin: AdminCapability, reportId: string | undefined, known?: AdminFeedbackReport) => {
    const seen: ReturnType<typeof useOpenedFromReport>[] = []
    const Probe = () => {
      seen.push(useOpenedFromReport(admin, reportId, known))
      return null
    }
    root = createRoot(document.createElement('div'))
    await act(async () => root!.render(<Probe />))
    return seen
  }
  const adminReading = (read: (id: string) => Promise<AdminFeedbackReport>) => {
    const getFeedbackReport = vi.fn<(id: string) => Promise<AdminFeedbackReport>>(read)
    return { admin: { getFeedbackReport } as unknown as AdminCapability, getFeedbackReport }
  }

  it('has nothing to wait for where the address names no report', async () => {
    const { admin, getFeedbackReport } = adminReading(async (id) => report(id))
    expect((await render(admin, undefined)).at(-1)).toMatchObject({ settled: true })
    expect(getFeedbackReport).not.toHaveBeenCalled()
  })

  it('uses the report in hand where it is the one the address names, without reading it again', async () => {
    const { admin, getFeedbackReport } = adminReading(async (id) => report(id))
    const known = report('r-1')
    expect((await render(admin, 'r-1', known)).at(-1)).toMatchObject({ report: known, settled: true })
    expect(getFeedbackReport).not.toHaveBeenCalled()
  })

  it('reads the report the address names where it has none, as in another tab, waiting until it has', async () => {
    const { admin, getFeedbackReport } = adminReading(async (id) => report(id))
    const seen = await render(admin, 'r-2', report('r-1'))
    expect(seen[0]).toMatchObject({ settled: false })
    expect(seen.at(-1)).toMatchObject({ report: report('r-2'), settled: true })
    expect(getFeedbackReport).toHaveBeenCalledExactlyOnceWith('r-2')
  })

  it('goes on with no report where the deployment says the one named is not there', async () => {
    const { admin } = adminReading(async () => { throw createFeedbackReportError(FEEDBACK_REPORT_ERROR_CODES.notFound) })
    const last = (await render(admin, 'r-gone')).at(-1)
    expect(last).toMatchObject({ settled: true, failure: undefined })
    expect(last?.report).toBeUndefined()
  })

  it('says why a report could not be read, which is not its being gone, and reads it again when asked', async () => {
    let fails = true
    const { admin, getFeedbackReport } = adminReading(async (id) => {
      if (fails) throw new Error('The connection was lost.')
      return report(id)
    })
    const seen = await render(admin, 'r-1')
    // What it was opened from can be looked into meanwhile.
    expect(seen.at(-1)).toMatchObject({ settled: true, failure: 'The connection was lost.' })
    expect(seen.at(-1)?.report).toBeUndefined()

    fails = false
    await act(async () => seen.at(-1)!.retry())
    expect(seen.at(-1)).toMatchObject({ report: report('r-1'), settled: true, failure: undefined })
    expect(getFeedbackReport).toHaveBeenCalledTimes(2)
  })

  it('keeps the report as it was last read when reading it again fails, and lets go of one that is gone', async () => {
    let fails: Error | undefined
    const { admin } = adminReading(async (id) => {
      if (fails) throw fails
      return report(id)
    })
    // Read in another tab, where none is in hand.
    const seen = await render(admin, 'r-1')
    expect(seen.at(-1)).toMatchObject({ report: report('r-1'), settled: true, failure: undefined })

    fails = new Error('The connection was lost.')
    await act(async () => seen.at(-1)!.retry())
    expect(seen.at(-1)).toMatchObject({ report: report('r-1'), settled: true, failure: 'The connection was lost.' })

    fails = createFeedbackReportError(FEEDBACK_REPORT_ERROR_CODES.notFound)
    await act(async () => seen.at(-1)!.retry())
    expect(seen.at(-1)).toMatchObject({ settled: true, failure: undefined })
    expect(seen.at(-1)?.report).toBeUndefined()
  })

  it('keeps a report the deployment said is gone as none when reading it again then fails, though it was in hand', async () => {
    let fails: Error | undefined
    const { admin } = adminReading(async (id) => {
      if (fails) throw fails
      return report(id)
    })
    const known = report('r-1')
    const seen = await render(admin, 'r-1', known)
    expect(seen.at(-1)?.report).toBe(known)

    // A failure before the server has said anything of it leaves the one in hand.
    fails = new Error('The connection was lost.')
    await act(async () => seen.at(-1)!.retry())
    expect(seen.at(-1)).toMatchObject({ report: known, failure: 'The connection was lost.' })

    fails = createFeedbackReportError(FEEDBACK_REPORT_ERROR_CODES.notFound)
    await act(async () => seen.at(-1)!.retry())
    expect(seen.at(-1)?.report).toBeUndefined()

    // The one in hand does not come back with a failure that may pass.
    fails = new Error('The connection was lost.')
    await act(async () => seen.at(-1)!.retry())
    expect(seen.at(-1)).toMatchObject({ settled: true, failure: 'The connection was lost.' })
    expect(seen.at(-1)?.report).toBeUndefined()
  })

  it('reads the report in hand again when asked, for its grant as it is now', async () => {
    const renewed = { ...report('r-1'), grant: { id: 'g-1', scope: 'account' as const, expiresAt: new Date('2026-12-30T00:00:00Z') } }
    const { admin, getFeedbackReport } = adminReading(async () => renewed)
    const known = report('r-1')
    const seen = await render(admin, 'r-1', known)
    expect(seen.at(-1)?.report).toBe(known)
    expect(getFeedbackReport).not.toHaveBeenCalled()

    await act(async () => seen.at(-1)!.retry())
    expect(seen.at(-1)?.report).toEqual(renewed)
    expect(getFeedbackReport).toHaveBeenCalledExactlyOnceWith('r-1')
  })
})
