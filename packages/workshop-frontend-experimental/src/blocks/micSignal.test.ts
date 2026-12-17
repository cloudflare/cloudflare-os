import { afterEach, describe, expect, it, vi } from 'vitest'
import { openMicSignal } from './micSignal'

afterEach(() => {
  vi.unstubAllGlobals()
})

describe('openMicSignal', () => {
  it('releases captured tracks if setting up the audio graph throws', async () => {
    const stop = vi.fn<() => void>()
    const stream = { getTracks: () => [{ stop }] }
    vi.stubGlobal('navigator', {
      permissions: { query: vi.fn<() => Promise<{ state: PermissionState }>>(async () => ({ state: 'granted' })) },
      mediaDevices: { getUserMedia: vi.fn<() => Promise<typeof stream>>(async () => stream) },
    })
    vi.stubGlobal('AudioContext', class {
      constructor() {
        throw new Error('audio context unavailable')
      }
    })

    expect(await openMicSignal()).toBeUndefined()
    expect(stop).toHaveBeenCalledTimes(1)
  })
})
