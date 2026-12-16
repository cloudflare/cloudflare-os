import { describe, expect, it } from 'vitest'
import { appOfNavId, settingsNavGroups } from './settingsSections'

const ids = (groups: ReturnType<typeof settingsNavGroups>) => groups.flatMap((group) => group.items.map((item) => item.id))

describe('settingsNavGroups', () => {
  it('lists the admins’ Reports only while feedback reports are shown', () => {
    expect(ids(settingsNavGroups(undefined, true))).toContain('admin-reports')
    expect(ids(settingsNavGroups(undefined, true, false))).not.toContain('admin-reports')
    // Nothing else is left out.
    expect(ids(settingsNavGroups(undefined, true, false)))
      .toEqual(ids(settingsNavGroups(undefined, true)).filter((id) => id !== 'admin-reports'))
  })

  it('lists the tools’ apps at the end of the user’s own parts, before the admins’', () => {
    const apps = [{ id: 'context', title: 'Skills' }, { id: 'scheduler', title: 'Scheduled' }]
    const groups = settingsNavGroups(undefined, true, true, apps)
    expect(groups.map(({ label }) => label)).toEqual([undefined, 'Admin'])
    expect(groups[0].items.map(({ id }) => appOfNavId(id) ?? id))
      .toEqual([...ids(settingsNavGroups(undefined, false)), 'context', 'scheduler'])
    // None of the parts reads as an app.
    expect(ids(settingsNavGroups(undefined, true)).some((id) => appOfNavId(id) !== undefined)).toBe(false)
  })
})
