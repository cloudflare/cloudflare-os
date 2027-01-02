// @vitest-environment jsdom
/* eslint-disable react/react-in-jsx-scope */

import { StrictMode, act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { accessSessionExpired, onAccessSignIn } from './accessSession'
import { ACCESS_CHECK_INTERVAL_MS, useAccessSignedOut } from './useAccessSignedOut'

vi.mock('./accessSession', () => ({
  accessSessionExpired: vi.fn<() => Promise<boolean>>(),
  onAccessSignIn: vi.fn<(listener: () => void) => () => void>(),
}))

const testGlobal = globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }
const previousActEnvironment = testGlobal.IS_REACT_ACT_ENVIRONMENT
testGlobal.IS_REACT_ACT_ENVIRONMENT = true
afterAll(() => {
  if (previousActEnvironment === undefined) delete testGlobal.IS_REACT_ACT_ENVIRONMENT
  else testGlobal.IS_REACT_ACT_ENVIRONMENT = previousActEnvironment
})

const later = async () => {
  await act(async () => { await vi.advanceTimersByTimeAsync(ACCESS_CHECK_INTERVAL_MS) })
}

describe('useAccessSignedOut', () => {
  let root: Root
  let visibility: DocumentVisibilityState
  let signedOut: boolean
  // Whoever listens for a page saying the user signed in: none once it stopped.
  let signedInElsewhere: (() => void) | undefined
  const onSignedIn = vi.fn<() => void>()
  const expired = vi.mocked(accessSessionExpired)

  const Session = ({ connectionLost, behindAccess }: { connectionLost: boolean; behindAccess: boolean }) => {
    signedOut = useAccessSignedOut(connectionLost, behindAccess, onSignedIn)
    return null
  }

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
    onSignedIn.mockReset()
    signedInElsewhere = undefined
    vi.mocked(onAccessSignIn).mockReset().mockImplementation((listener) => {
      signedInElsewhere = listener
      return () => {
        signedInElsewhere = undefined
      }
    })
    root = createRoot(document.createElement('div'))
  })

  afterEach(() => {
    act(() => root.unmount())
    vi.useRealTimers()
    vi.restoreAllMocks()
  })

  it('says so once the connection is lost to an expired Access session', async () => {
    expired.mockResolvedValue(true)
    await render(false)
    expect(expired).not.toHaveBeenCalled()
    await render(true)
    expect(signedOut).toBe(true)
  })

  it('asks nothing on a deployment not behind Access', async () => {
    await render(true, false)
    await later()
    expect(expired).not.toHaveBeenCalled()
    expect(signedOut).toBe(false)
  })

  it('keeps asking while the connection stays lost, until Access says so, and then no more', async () => {
    await render(true)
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
    await render(true)
    await later()
    expect(expired).not.toHaveBeenCalled()

    visibility = 'visible'
    await act(async () => { document.dispatchEvent(new Event('visibilitychange')) })
    expect(signedOut).toBe(true)
  })

  it('reconnects the moment a page says the user signed in', async () => {
    expired.mockResolvedValue(true)
    await render(true)
    expect(onSignedIn).not.toHaveBeenCalled()
    signedInElsewhere!()
    expect(onSignedIn).toHaveBeenCalledOnce()

    await render(false)
    expect(signedInElsewhere).toBeUndefined()
  })

  it('starts unknown again at the next loss', async () => {
    expired.mockResolvedValue(true)
    await render(true)
    await render(false)
    expect(signedOut).toBe(false)

    expired.mockResolvedValue(false)
    await render(true)
    expect(signedOut).toBe(false)
  })

  it('takes no answer that arrives once the connection is back', async () => {
    const answer = Promise.withResolvers<boolean>()
    expired.mockReturnValue(answer.promise)
    await render(true)
    await render(false)
    await act(async () => { answer.resolve(true) })
    expect(signedOut).toBe(false)
  })
})
