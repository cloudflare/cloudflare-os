import { describe, expect, it } from 'vitest'
import { settingsNavGroups } from './settingsSections'

const ids = (groups: ReturnType<typeof settingsNavGroups>) => groups.flatMap((group) => group.items.map((item) => item.id))

describe('settingsNavGroups', () => {
  it('lists the admins’ Reports only while feedback reports are shown', () => {
    expect(ids(settingsNavGroups(undefined, true))).toContain('admin-reports')
    expect(ids(settingsNavGroups(undefined, true, false))).not.toContain('admin-reports')
    // Nothing else is left out.
    expect(ids(settingsNavGroups(undefined, true, false)))
      .toEqual(ids(settingsNavGroups(undefined, true)).filter((id) => id !== 'admin-reports'))
  })
})
