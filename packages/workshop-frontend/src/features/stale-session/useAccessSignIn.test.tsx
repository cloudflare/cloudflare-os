// @vitest-environment jsdom
/* eslint-disable react/react-in-jsx-scope */

import { StrictMode, act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { accessSessionExpired, signInAgain } from './accessSession'
import { ACCESS_CHECK_INTERVAL_MS, useAccessSignIn } from './useAccessSignIn'

vi.mock('./accessSession', () => ({
  accessSessionExpired: vi.fn<() => Promise<boolean>>(),
  signInAgain: vi.fn<() => boolean>(),
}))

const testGlobal = globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }
const previousActEnvironment = testGlobal.IS_REACT_ACT_ENVIRONMENT
testGlobal.IS_REACT_ACT_ENVIRONMENT = true
afterAll(() => {
  if (previousActEnvironment === undefined) delete testGlobal.IS_REACT_ACT_ENVIRONMENT
  else testGlobal.IS_REACT_ACT_ENVIRONMENT = previousActEnvironment
})

const Session = ({ connectionLost, behindAccess }: { connectionLost: boolean; behindAccess: boolean }) => {
  useAccessSignIn(connectionLost, behindAccess)
  return null
}

describe('useAccessSignIn', () => {
  let root: Root
  let visibility: DocumentVisibilityState
  const expired = vi.mocked(accessSessionExpired)
  const signIn = vi.mocked(signInAgain)

  const render = async (connectionLost: boolean, behindAccess = true) => {
    await act(async () => {
      root.render(
        <StrictMode>
          <Session connectionLost={connectionLost} behindAccess={behindAccess} />
        </StrictMode>,
      )
    })
  }

  beforeEach(() => {
    vi.useFakeTimers()
    visibility = 'visible'
    vi.spyOn(document, 'visibilityState', 'get').mockImplementation(() => visibility)
    expired.mockReset().mockResolvedValue(false)
    signIn.mockReset()
    root = createRoot(document.createElement('div'))
  })

  afterEach(() => {
    act(() => root.unmount())
    vi.useRealTimers()
    vi.restoreAllMocks()
  })

  it('goes to sign in once the connection is lost to an expired Access session', async () => {
    expired.mockResolvedValue(true)
    await render(true)
    expect(signIn).toHaveBeenCalled()
  })

  it('asks nothing while the connection is up, or on a deployment not behind Access', async () => {
    await render(false)
    await render(true, false)
    await act(async () => { await vi.advanceTimersByTimeAsync(ACCESS_CHECK_INTERVAL_MS) })
    expect(expired).not.toHaveBeenCalled()
  })

  it('keeps asking while the connection stays lost, as the session may expire meanwhile', async () => {
    await render(true)
    expect(signIn).not.toHaveBeenCalled()
    expired.mockResolvedValue(true)
    await act(async () => { await vi.advanceTimersByTimeAsync(ACCESS_CHECK_INTERVAL_MS) })
    expect(signIn).toHaveBeenCalledOnce()
  })

  it('leaves a hidden tab where it is until it is shown', async () => {
    visibility = 'hidden'
    expired.mockResolvedValue(true)
    await render(true)
    await act(async () => { await vi.advanceTimersByTimeAsync(ACCESS_CHECK_INTERVAL_MS) })
    expect(expired).not.toHaveBeenCalled()

    visibility = 'visible'
    await act(async () => { document.dispatchEvent(new Event('visibilitychange')) })
    expect(signIn).toHaveBeenCalledOnce()
  })

  it('leaves a tab hidden before Access answered where it is, until it is shown', async () => {
    const answer = Promise.withResolvers<boolean>()
    // Each of StrictMode's two runs of the effect asks; the one let go is not waited for.
    expired.mockReturnValueOnce(Promise.resolve(true)).mockReturnValueOnce(answer.promise).mockResolvedValue(true)
    await render(true)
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
    await render(true)
    await render(false)
    await act(async () => { answer.resolve(true) })
    expect(signIn).not.toHaveBeenCalled()
  })
})
