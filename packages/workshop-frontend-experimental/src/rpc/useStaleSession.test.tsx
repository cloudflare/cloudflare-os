// @vitest-environment jsdom
/* eslint-disable react/react-in-jsx-scope */
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { RpcStub } from 'capnweb'
import type { PublicApi } from '@gadgets/workshop-shared/api'
import { accessSessionExpired, signInAgain } from './accessSession'
import type { Connection, ConnectionSnapshot } from './Connection'
import { ACCESS_CHECK_INTERVAL_MS, useAccessSignIn } from './useStaleSession'

vi.mock('./accessSession', () => ({
  accessSessionExpired: vi.fn<() => Promise<boolean>>(),
  signInAgain: vi.fn<() => boolean>(),
}))

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const UP = { publicApi: {} as RpcStub<PublicApi> }
const DOWN = { publicApi: null }

function Harness({ connection, access }: { connection: Connection; access: boolean }) {
  useAccessSignIn(connection, access)
  return null
}

describe('useAccessSignIn', () => {
  let root: Root
  let visibility: DocumentVisibilityState
  let snapshot: ConnectionSnapshot
  const listeners = new Set<() => void>()
  const connection = {
    subscribe: (listener: () => void) => {
      listeners.add(listener)
      return () => void listeners.delete(listener)
    },
    getSnapshot: () => snapshot,
  } as Connection
  const expired = vi.mocked(accessSessionExpired)
  const signIn = vi.mocked(signInAgain)

  // The connection drops, or is made again.
  const becomes = async (next: ConnectionSnapshot) => {
    await act(async () => {
      snapshot = next
      listeners.forEach((listener) => listener())
    })
  }

  const render = async (access = true) => {
    await act(async () => root.render(<Harness connection={connection} access={access} />))
  }

  beforeEach(() => {
    vi.useFakeTimers()
    visibility = 'visible'
    vi.spyOn(document, 'visibilityState', 'get').mockImplementation(() => visibility)
    expired.mockReset().mockResolvedValue(false)
    signIn.mockReset()
    snapshot = UP
    root = createRoot(document.createElement('div'))
  })

  afterEach(async () => {
    await act(async () => root.unmount())
    vi.useRealTimers()
    vi.restoreAllMocks()
  })

  it('goes to sign in once the connection is lost to an Access session that ran out', async () => {
    expired.mockResolvedValue(true)
    await render()
    expect(expired).not.toHaveBeenCalled()
    await becomes(DOWN)
    expect(signIn).toHaveBeenCalledOnce()
  })

  it('asks nothing where the deployment is not behind Access', async () => {
    await render(false)
    await becomes(DOWN)
    await act(async () => { await vi.advanceTimersByTimeAsync(ACCESS_CHECK_INTERVAL_MS) })
    expect(expired).not.toHaveBeenCalled()
  })

  it('keeps asking while the connection stays down, as the session may run out meanwhile', async () => {
    await render()
    await becomes(DOWN)
    expect(signIn).not.toHaveBeenCalled()
    expired.mockResolvedValue(true)
    await act(async () => { await vi.advanceTimersByTimeAsync(ACCESS_CHECK_INTERVAL_MS) })
    expect(signIn).toHaveBeenCalledOnce()
  })

  it('leaves a hidden tab where it is until it is shown', async () => {
    visibility = 'hidden'
    expired.mockResolvedValue(true)
    await render()
    await becomes(DOWN)
    await act(async () => { await vi.advanceTimersByTimeAsync(ACCESS_CHECK_INTERVAL_MS) })
    expect(expired).not.toHaveBeenCalled()

    visibility = 'visible'
    await act(async () => { document.dispatchEvent(new Event('visibilitychange')) })
    expect(signIn).toHaveBeenCalledOnce()
  })

  it('leaves a tab hidden before Access answered where it is, until it is shown', async () => {
    const answer = Promise.withResolvers<boolean>()
    expired.mockReturnValueOnce(answer.promise).mockResolvedValue(true)
    await render()
    await becomes(DOWN)
    visibility = 'hidden'
    await act(async () => { answer.resolve(true) })
    expect(signIn).not.toHaveBeenCalled()

    visibility = 'visible'
    await act(async () => { document.dispatchEvent(new Event('visibilitychange')) })
    expect(signIn).toHaveBeenCalledOnce()
  })

  it('stays once the connection is back before Access answered', async () => {
    const answer = Promise.withResolvers<boolean>()
    expired.mockReturnValue(answer.promise)
    await render()
    await becomes(DOWN)
    await becomes(UP)
    await act(async () => { answer.resolve(true) })
    expect(signIn).not.toHaveBeenCalled()
  })
})
