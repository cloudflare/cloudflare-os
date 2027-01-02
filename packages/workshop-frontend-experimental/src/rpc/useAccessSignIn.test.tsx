// @vitest-environment jsdom
/* eslint-disable react/react-in-jsx-scope */
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { RpcStub } from 'capnweb'
import type { PublicApi } from '@gadgets/workshop-shared/api'
import { accessSessionExpired, onAccessSignIn, openAccessSignIn } from './accessSession'
import type { Connection, ConnectionSnapshot } from './Connection'
import { ACCESS_CHECK_INTERVAL_MS, useAccessSignedOut, useAccessSignInWindow } from './useAccessSignIn'

vi.mock('./accessSession', () => ({
  accessSessionExpired: vi.fn<() => Promise<boolean>>(),
  onAccessSignIn: vi.fn<(listener: () => void) => () => void>(),
  openAccessSignIn: vi.fn<() => boolean>(),
}))

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const UP = { publicApi: {} as RpcStub<PublicApi> }
const DOWN = { publicApi: null }

let root: Root

beforeEach(() => {
  root = createRoot(document.createElement('div'))
})

afterEach(async () => {
  await act(async () => root.unmount())
  vi.restoreAllMocks()
})

const later = async () => {
  await act(async () => { await vi.advanceTimersByTimeAsync(ACCESS_CHECK_INTERVAL_MS) })
}

describe('useAccessSignedOut', () => {
  let visibility: DocumentVisibilityState
  let snapshot: ConnectionSnapshot
  let signedOut: boolean
  // Whoever listens for a page saying the viewer signed in: none once it stopped.
  let signedInElsewhere: (() => void) | undefined
  const listeners = new Set<() => void>()
  const retryNow = vi.fn<() => void>()
  const connection = {
    subscribe: (listener: () => void) => {
      listeners.add(listener)
      return () => void listeners.delete(listener)
    },
    getSnapshot: () => snapshot,
    retryNow,
  } as unknown as Connection
  const expired = vi.mocked(accessSessionExpired)

  function Harness({ access }: { access: boolean }) {
    signedOut = useAccessSignedOut(connection, access)
    return null
  }

  // The connection drops, or is made again.
  const becomes = async (next: ConnectionSnapshot) => {
    await act(async () => {
      snapshot = next
      listeners.forEach((listener) => listener())
    })
  }
  const render = async (access = true) => {
    await act(async () => root.render(<Harness access={access} />))
  }

  beforeEach(() => {
    vi.useFakeTimers()
    visibility = 'visible'
    vi.spyOn(document, 'visibilityState', 'get').mockImplementation(() => visibility)
    expired.mockReset().mockResolvedValue(false)
    retryNow.mockReset()
    signedInElsewhere = undefined
    vi.mocked(onAccessSignIn).mockReset().mockImplementation((listener) => {
      signedInElsewhere = listener
      return () => {
        signedInElsewhere = undefined
      }
    })
    snapshot = UP
  })

  afterEach(() => {
    vi.useRealTimers()
  })

  it('says so once the connection is lost to an Access session that ran out', async () => {
    expired.mockResolvedValue(true)
    await render()
    expect(expired).not.toHaveBeenCalled()
    await becomes(DOWN)
    expect(signedOut).toBe(true)
  })

  it('asks nothing where the deployment is not behind Access', async () => {
    await render(false)
    await becomes(DOWN)
    await later()
    expect(expired).not.toHaveBeenCalled()
    expect(signedOut).toBe(false)
  })

  it('keeps asking while the connection stays down, until Access says so, and then no more', async () => {
    await render()
    await becomes(DOWN)
    expect(signedOut).toBe(false)

    expired.mockResolvedValue(true)
    await later()
    expect(signedOut).toBe(true)

    // Signed in again meanwhile, in a window that told nobody: still so until the connection is back.
    expired.mockClear().mockResolvedValue(false)
    await later()
    expect(expired).not.toHaveBeenCalled()
    expect(signedOut).toBe(true)
  })

  it('leaves a hidden tab unasked until it is shown', async () => {
    visibility = 'hidden'
    expired.mockResolvedValue(true)
    await render()
    await becomes(DOWN)
    await later()
    expect(expired).not.toHaveBeenCalled()

    visibility = 'visible'
    await act(async () => { document.dispatchEvent(new Event('visibilitychange')) })
    expect(signedOut).toBe(true)
  })

  it('tries the connection again the moment a page says the viewer signed in', async () => {
    expired.mockResolvedValue(true)
    await render()
    await becomes(DOWN)
    expect(retryNow).not.toHaveBeenCalled()
    signedInElsewhere!()
    expect(retryNow).toHaveBeenCalledOnce()

    await becomes(UP)
    expect(signedInElsewhere).toBeUndefined()
  })

  it('starts unknown again at the next drop', async () => {
    expired.mockResolvedValue(true)
    await render()
    await becomes(DOWN)
    await becomes(UP)
    expect(signedOut).toBe(false)

    // As a train going into a tunnel, signed in.
    expired.mockResolvedValue(false)
    await becomes(DOWN)
    expect(signedOut).toBe(false)
  })

  it('takes no answer that arrives once the connection is back', async () => {
    const answer = Promise.withResolvers<boolean>()
    expired.mockReturnValue(answer.promise)
    await render()
    await becomes(DOWN)
    await becomes(UP)
    await act(async () => { answer.resolve(true) })
    expect(signedOut).toBe(false)
  })
})

describe('useAccessSignInWindow', () => {
  let signIn: ReturnType<typeof useAccessSignInWindow>
  const open = vi.mocked(openAccessSignIn)

  function Harness({ signedOut }: { signedOut: boolean }) {
    signIn = useAccessSignInWindow(signedOut)
    return null
  }
  const render = async (signedOut: boolean) => {
    await act(async () => root.render(<Harness signedOut={signedOut} />))
  }

  it('is there only while the viewer is signed out', async () => {
    await render(false)
    expect(signIn).toBeUndefined()
    await render(true)
    expect(signIn).toMatchObject({ blocked: false })
  })

  it('says that the browser blocked the window, until one opens or the viewer is signed in', async () => {
    await render(true)
    open.mockReturnValue(false)
    await act(async () => signIn!.open())
    expect(signIn!.blocked).toBe(true)

    open.mockReturnValue(true)
    await act(async () => signIn!.open())
    expect(signIn!.blocked).toBe(false)

    open.mockReturnValue(false)
    await act(async () => signIn!.open())
    await render(false)
    await render(true)
    expect(signIn!.blocked).toBe(false)
  })
})
