import { describe, expect, it } from 'vitest'
import { createMemoryHistory } from '@tanstack/react-router'
import { atSettingsStart, furtherIntoSettings, intoSettingsPart, reportFromList, settingsExitSteps, settingsMenuSteps } from './-settingsSteps'

describe('steps into the settings', () => {
  it('goes back one step out of settings opened from the user’s menu', () => {
    expect(settingsExitSteps({ settingsOpenedHere: true })).toBe(1)
  })

  it('goes back past a report and the Audit log to where the settings were opened', () => {
    const report = reportFromList({ settingsOpenedHere: true })
    const audit = furtherIntoSettings(report)
    expect(report).toEqual({ settingsOpenedHere: true, settingsSteps: 1, reportOpenedHere: true })
    // Only the report itself was opened from the list.
    expect(audit.reportOpenedHere).toBeUndefined()
    expect(settingsExitSteps(audit)).toBe(3)
  })

  it('goes home from settings come to some other way, however far into them', () => {
    expect(settingsExitSteps({})).toBeUndefined()
    expect(settingsExitSteps(furtherIntoSettings({}))).toBeUndefined()
  })

  it('goes back to the list of the parts past the steps taken in a part, on a narrow screen', () => {
    const part = intoSettingsPart({ settingsOpenedHere: true })
    expect(settingsMenuSteps(part)).toBe(1)
    const report = reportFromList(part)
    expect(settingsMenuSteps(report)).toBe(2)
    expect(settingsMenuSteps(furtherIntoSettings(report))).toBe(3)
    // And the way out of the settings goes back past the part too.
    expect(settingsExitSteps(report)).toBe(3)
  })

  it('replaces the part with the list when the part was not gone into from it', () => {
    expect(settingsMenuSteps({})).toBeUndefined()
    expect(settingsMenuSteps(reportFromList({ settingsOpenedHere: true }))).toBeUndefined()
  })
})

describe('choosing a part of the settings in place', () => {
  it('goes back to the entry the settings started on before it replaces that one', () => {
    const history = createMemoryHistory({ initialEntries: ['/workspaces'] })
    history.push('/settings', { settingsOpenedHere: true })
    const report = reportFromList(history.location.state)
    history.push('/settings?section=admin-reports&report=r1', report)
    history.push('/settings?section=admin-audit&workspace=w1', furtherIntoSettings(report))

    atSettingsStart(history, history.location.state, () => history.replace('/settings?section=admin-reports', { settingsOpenedHere: true }))

    expect(history.location.pathname + history.location.search).toBe('/settings?section=admin-reports')
    // Back leaves the settings, rather than reopening the report.
    history.back()
    expect(history.location.pathname).toBe('/workspaces')
  })

  it('replaces in place when no step was taken', () => {
    const history = createMemoryHistory({ initialEntries: ['/workspaces'] })
    history.push('/settings', { settingsOpenedHere: true })
    const replaced: string[] = []
    atSettingsStart(history, history.location.state, () => replaced.push(history.location.pathname))
    expect(replaced).toEqual(['/settings'])
  })
})
