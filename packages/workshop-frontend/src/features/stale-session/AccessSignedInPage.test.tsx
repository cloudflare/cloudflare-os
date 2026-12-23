// @vitest-environment jsdom
/* eslint-disable react/react-in-jsx-scope */

import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { ServerConfig } from '@gadgets/workshop-shared/api'
import { ServerConfigContext } from '../../ServerConfigContext'
import { announceAccessSignIn } from './accessSession'
import { AccessSignedInPage } from './AccessSignedInPage'

vi.mock('./accessSession', () => ({ announceAccessSignIn: vi.fn<() => void>() }))
// Where a deployment not behind Access sends the page: only that it was sent matters here.
vi.mock('@tanstack/react-router', () => ({ Navigate: ({ to }: { to: string }) => `gone to ${to}` }))

const testGlobal = globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }
const previousActEnvironment = testGlobal.IS_REACT_ACT_ENVIRONMENT
testGlobal.IS_REACT_ACT_ENVIRONMENT = true
afterAll(() => {
  if (previousActEnvironment === undefined) delete testGlobal.IS_REACT_ACT_ENVIRONMENT
  else testGlobal.IS_REACT_ACT_ENVIRONMENT = previousActEnvironment
})

describe('AccessSignedInPage', () => {
  let host: HTMLDivElement
  let root: Root
  const announce = vi.mocked(announceAccessSignIn)
  const close = vi.fn<() => void>()

  const render = async (config: Pick<ServerConfig, 'authMode'> | null) => {
    await act(async () => {
      root.render(
        <ServerConfigContext.Provider value={config as ServerConfig | null}>
          <AccessSignedInPage />
        </ServerConfigContext.Provider>,
      )
    })
  }

  beforeEach(() => {
    announce.mockReset()
    close.mockReset()
    vi.spyOn(window, 'close').mockImplementation(close)
    host = document.createElement('div')
    root = createRoot(host)
  })

  afterEach(() => {
    act(() => root.unmount())
    vi.restoreAllMocks()
  })

  it('waits for the deployment to confirm it, then tells the app’s other pages and closes itself', async () => {
    await render(null)
    expect(host.textContent).toBe('Finishing up…')
    expect(announce).not.toHaveBeenCalled()

    await render({ authMode: 'cfAccess' })
    expect(announce).toHaveBeenCalledOnce()
    expect(close).toHaveBeenCalledOnce()
    expect(host.textContent).toContain('You’re signed in')
  })

  it('goes home on a deployment not behind Access, telling nobody', async () => {
    await render({ authMode: 'token' })
    expect(host.textContent).toBe('gone to /')
    expect(announce).not.toHaveBeenCalled()
    expect(close).not.toHaveBeenCalled()
  })
})
