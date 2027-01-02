/* eslint-disable react/react-in-jsx-scope */
import { useState } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { page, userEvent } from 'vitest/browser'
import { Tooltip } from '@cloudflare/kumo/primitives/tooltip'
import '@/styles.css'
import { ConnectButton } from '@/components/ConnectButton'
import { ConnectionIsland, type ConnectionIslandState } from './ConnectionIsland'

let host: HTMLDivElement | undefined
let root: Root | undefined

afterEach(() => {
  root?.unmount()
  host?.remove()
  host = undefined
  root = undefined
})

const mount = (node: React.ReactNode, className?: string) => {
  host = document.createElement('div')
  if (className) host.className = className
  document.body.appendChild(host)
  root = createRoot(host)
  root.render(node)
  return host
}

describe('ConnectionIsland & ConnectButton browser behavior', () => {
  it('keeps Reconnect inside 320px and 375px viewports with a long account label', async () => {
    for (const width of [320, 375]) {
      await page.viewport(width, 640)
      const onReconnect = vi.fn<() => void>()
      const container = mount(
        <ConnectionIsland
          state={{ status: 'expired', name: 'Google (alice@work.com)', onReconnect }}
          onDismiss={() => {}}
        />,
        'fixed inset-x-0 top-3 flex justify-center',
      )

      const button = await vi.waitFor(() => {
        const found = Array.from(container.querySelectorAll('button')).find(
          (b) => b.textContent?.trim() === 'Reconnect',
        )
        expect(found).toBeDefined()
        return found!
      })

      await vi.waitFor(() => {
        const rect = button.getBoundingClientRect()
        expect(rect.width).toBeGreaterThan(0)
        expect(rect.left).toBeGreaterThanOrEqual(0)
        expect(rect.right).toBeLessThanOrEqual(width)
      })

      await userEvent.click(button)
      expect(onReconnect).toHaveBeenCalledTimes(1)

      root?.unmount()
      host?.remove()
      root = undefined
      host = undefined
    }
  })

  it('keeps Sign in inside a 320px viewport, says what to do once the window was blocked, then that the viewer is signed in', async () => {
    await page.viewport(320, 640)
    function Harness() {
      const [state, setState] = useState<ConnectionIslandState>({ status: 'signedOut', blocked: false, onSignIn: () => {} })
      if (state.status !== 'signedOut') return <ConnectionIsland state={state} onDismiss={() => {}} />
      // The first window is blocked; the next opens, and is signed in.
      const onSignIn = () => setState(state.blocked ? { status: 'reconnected', signedIn: true } : { ...state, blocked: true })
      return <ConnectionIsland state={{ ...state, onSignIn }} onDismiss={() => {}} />
    }

    const container = mount(<Harness />, 'fixed inset-x-0 top-3 flex justify-center')
    const signIn = () => Array.from(container.querySelectorAll('button')).find((b) => b.textContent?.trim() === 'Sign in')
    const fits = async () => {
      await vi.waitFor(() => {
        const rect = signIn()!.getBoundingClientRect()
        expect(rect.width).toBeGreaterThan(0)
        expect(rect.left).toBeGreaterThanOrEqual(0)
        expect(rect.right).toBeLessThanOrEqual(320)
      })
    }

    await vi.waitFor(() => expect(container.textContent).toContain('You’re signed out'))
    await fits()
    await userEvent.click(signIn()!)
    await vi.waitFor(() => expect(container.textContent).toContain('Allow pop-ups to sign in'))
    await fits()
    await userEvent.click(signIn()!)
    await vi.waitFor(() => expect(container.textContent).toContain('Signed in'))
    expect(signIn()).toBeUndefined()
  })

  it('transitions from expired notice to reconnected confirmation', async () => {
    await page.viewport(1024, 640)
    function Harness() {
      const [state, setState] = useState<ConnectionIslandState>({
        status: 'expired',
        name: 'Google (alice@work.com)',
        onReconnect: () => setState({ status: 'reconnected', name: 'Google' }),
      })
      return <ConnectionIsland state={state} onDismiss={() => {}} />
    }

    const container = mount(<Harness />, 'fixed inset-x-0 top-3 flex justify-center')
    const button = await vi.waitFor(() => {
      const found = Array.from(container.querySelectorAll('button')).find(
        (b) => b.textContent?.trim() === 'Reconnect',
      )
      expect(found).toBeDefined()
      return found!
    })
    await userEvent.click(button)
    await vi.waitFor(() => {
      expect(container.textContent).toContain('Google reconnected')
    })
  })

  it('preserves keyboard focus on ConnectButton across expiry and recovery and shows the tooltip on focus', async () => {
    await page.viewport(1024, 640)
    let setExpired!: (names: string[]) => void

    function Harness() {
      const [expired, update] = useState<string[]>([])
      setExpired = update
      return (
        <Tooltip.Provider delay={0}>
          <ConnectButton expired={expired} onConnect={() => {}} />
        </Tooltip.Provider>
      )
    }

    const container = mount(<Harness />, 'p-10')
    const button = await vi.waitFor(() => {
      const found = container.querySelector('button')
      expect(found).not.toBeNull()
      return found!
    })

    await userEvent.tab()
    expect(document.activeElement).toBe(button)

    // Account expires while focused -> same button stays focused and tooltip shows expired service.
    setExpired(['Google'])
    await vi.waitFor(() => {
      expect(button.getAttribute('aria-label')).toContain('1 connection needs reconnection')
      expect(document.activeElement).toBe(button)
      expect(document.body.textContent).toContain('1 connection needs reconnection: Google')
    })

    // Account recovers while focused -> same button stays focused.
    setExpired([])
    await vi.waitFor(() => {
      expect(button.getAttribute('aria-label')).toBe('Connect an app')
      expect(document.activeElement).toBe(button)
    })
  })
})
