import { describe, expect, it } from 'vitest'
import { ADMIN_SECTION_IDS, adminNavGroups, type AdminNavState } from './adminSections'

const items = (state: AdminNavState) => adminNavGroups(state).flatMap((group) => group.items)
const ids = (state: AdminNavState) => items(state).map(({ id }) => id)

describe('adminNavGroups', () => {
  it('lists every part while nothing is known to be missing, the Overview first with no heading', () => {
    const groups = adminNavGroups({ reports: true })
    expect(groups.map(({ label }) => label)).toEqual([undefined, 'Support', 'Setup', 'Oversight'])
    expect(groups.flatMap((group) => group.items.map(({ id }) => id))).toEqual([...ADMIN_SECTION_IDS])
  })

  it('leaves out what the deployment has nothing for, once that is known', () => {
    expect(ids({ reports: false })).not.toContain('reports')
    expect(ids({ reports: true, gatewayModels: false })).not.toContain('models')
    expect(ids({ reports: true, updates: false })).not.toContain('updates')
    // Nothing else goes with them.
    expect(ids({ reports: false, gatewayModels: false, updates: false }))
      .toEqual(ADMIN_SECTION_IDS.filter((id) => id !== 'reports' && id !== 'models' && id !== 'updates'))
  })

  it('says what waits in a part: reports nobody holds, requests to decide, a newer release', () => {
    const waiting = items({ reports: true, unassignedReports: 2, pendingRequests: 1, updateAvailable: true })
    expect(waiting.find(({ id }) => id === 'reports')?.waiting).toBe(2)
    expect(waiting.find(({ id }) => id === 'access')?.waiting).toBe(1)
    expect(waiting.find(({ id }) => id === 'updates')?.marked).toBe(true)
    expect(waiting.filter(({ id }) => id !== 'reports' && id !== 'access').every(({ waiting: count }) => count === undefined)).toBe(true)
  })

  it('gives each part its address where one is asked for', () => {
    const [first] = adminNavGroups({ reports: true }, (section) => `/admin?section=${section}`)
    expect(first.items[0].href).toBe('/admin?section=overview')
  })
})
