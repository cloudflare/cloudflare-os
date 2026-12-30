import { afterEach, describe, expect, it, vi } from 'vitest'
import type { ServerConfig } from '@gadgets/workshop-shared/api'

afterEach(() => {
  vi.resetModules()
  vi.doUnmock('./sharedConnection')
})

// The module as a page loads it, over a connection that answers `config`.
const load = async (config: Partial<ServerConfig>) => {
  const getServerConfig = vi.fn<() => Promise<ServerConfig>>(async () => config as ServerConfig)
  vi.doMock('./sharedConnection', () => ({
    sharedConnection: () => ({ getSnapshot: () => ({ publicApi: { getServerConfig } }), subscribe: () => () => {} }),
  }))
  return { ...(await import('./serverConfig')), getServerConfig }
}

describe('setServerConfig', () => {
  it('lays a setting changed here over what was read, for whoever reads it next', async () => {
    const { readServerConfig, setServerConfig, getServerConfig } = await load({ snapshotSharingEnabled: false, signupsEnabled: true })
    expect(await readServerConfig()).toMatchObject({ snapshotSharingEnabled: false })

    setServerConfig({ snapshotSharingEnabled: true })
    expect(await readServerConfig()).toMatchObject({ snapshotSharingEnabled: true, signupsEnabled: true })
    // Without asking the server again.
    expect(getServerConfig).toHaveBeenCalledTimes(1)
  })

  it('changes nothing before the setup has been read, which then brings it', async () => {
    const { readServerConfig, setServerConfig } = await load({ snapshotSharingEnabled: true })
    setServerConfig({ snapshotSharingEnabled: false })
    expect(await readServerConfig()).toMatchObject({ snapshotSharingEnabled: true })
  })
})
