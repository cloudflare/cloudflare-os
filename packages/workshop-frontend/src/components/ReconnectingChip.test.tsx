// @vitest-environment jsdom
/* eslint-disable react/react-in-jsx-scope */

import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { openAccessSignIn } from '../features/stale-session/accessSession'
import { AccessSignedOutContext } from '../features/stale-session/AccessSignedOutContext'
import ReconnectingChip from './ReconnectingChip'

vi.mock('../features/stale-session/accessSession', () => ({ openAccessSignIn: vi.fn<() => boolean>() }))

const testGlobal = globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }
const previousActEnvironment = testGlobal.IS_REACT_ACT_ENVIRONMENT
testGlobal.IS_REACT_ACT_ENVIRONMENT = true
afterAll(() => {
  if (previousActEnvironment === undefined) delete testGlobal.IS_REACT_ACT_ENVIRONMENT
  else testGlobal.IS_REACT_ACT_ENVIRONMENT = previousActEnvironment
})

describe('ReconnectingChip', () => {
  let host: HTMLDivElement
  let root: Root
  const open = vi.mocked(openAccessSignIn)

  const render = async (signedOut: boolean) => {
    await act(async () => {
      root.render(
        <AccessSignedOutContext.Provider value={signedOut}>
          <ReconnectingChip />
        </AccessSignedOutContext.Provider>,
      )
    })
  }
  const signIn = () => host.querySelector('button')

  beforeEach(() => {
    open.mockReset().mockReturnValue(true)
    host = document.createElement('div')
    root = createRoot(host)
  })

  afterEach(() => {
    act(() => root.unmount())
  })

  it('says it is reconnecting, with nothing to press', async () => {
    await render(false)
    expect(host.textContent).toBe('Reconnecting…')
    expect(signIn()).toBeNull()
  })

  it('says the user is signed out, with the way to sign in again beside the page', async () => {
    await render(true)
    expect(host.textContent).toBe('Signed outSign in')
    await act(async () => signIn()!.click())
    expect(open).toHaveBeenCalledOnce()
    expect(host.textContent).toBe('Signed outSign in')
  })

  it('says what to do when the browser blocked the window', async () => {
    open.mockReturnValue(false)
    await render(true)
    await act(async () => signIn()!.click())
    expect(host.textContent).toBe('Allow pop-ups to sign inSign in')
  })
})
