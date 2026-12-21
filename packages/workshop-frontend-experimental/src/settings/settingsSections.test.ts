import { describe, expect, it } from 'vitest'
import { appOfNavId, settingsNavGroups } from './settingsSections'

const ids = (groups: ReturnType<typeof settingsNavGroups>) => groups.flatMap((group) => group.items.map((item) => item.id))

describe('settingsNavGroups', () => {
  it('lists the tools’ apps at the end of the user’s own parts', () => {
    const apps = [{ id: 'context', title: 'Skills' }, { id: 'scheduler', title: 'Scheduled' }]
    const groups = settingsNavGroups(undefined, apps)
    expect(groups.map(({ label }) => label)).toEqual([undefined])
    expect(groups[0].items.map(({ id }) => appOfNavId(id) ?? id)).toEqual([...ids(settingsNavGroups()), 'context', 'scheduler'])
    // None of the parts reads as an app.
    expect(ids(settingsNavGroups()).some((id) => appOfNavId(id) !== undefined)).toBe(false)
  })

  it('has none of the deployment’s own settings, which are its admin area', () => {
    expect(ids(settingsNavGroups()).some((id) => id.startsWith('admin'))).toBe(false)
  })
})
