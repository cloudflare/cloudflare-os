// @vitest-environment jsdom

import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ConfirmMenu } from './ConfirmMenu'

const testGlobal = globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }

describe('ConfirmMenu', () => {
  let container: HTMLDivElement
  let root: Root

  beforeEach(() => {
    testGlobal.IS_REACT_ACT_ENVIRONMENT = true
    // The menu sizes itself to its trigger, which jsdom has no observer for.
    vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} })
    container = document.body.appendChild(document.createElement('div'))
    root = createRoot(container)
  })

  afterEach(() => {
    act(() => root.unmount())
    container.remove()
    document.body.innerHTML = ''
    vi.unstubAllGlobals()
  })

  it('names what is asked and what it does to whoever cannot see them', async () => {
    await act(async () => root.render(
      <ConfirmMenu label="Disconnect…" title="Disconnect Google?" description="Gadgets that use it stop working." confirmLabel="Disconnect" onConfirm={() => {}} />,
    ))
    await act(async () => { container.querySelector('button')?.click() })

    const text = (ids: string | null) => (ids ?? '').split(' ').map((id) => document.getElementById(id)?.textContent).join(' ')
    const confirm = [...document.body.querySelectorAll<HTMLElement>('[role="menuitem"]')]
      .find((item) => item.textContent === 'Disconnect')
    expect(text(confirm?.getAttribute('aria-describedby') ?? null))
      .toBe('Disconnect Google? Gadgets that use it stop working.')
    expect(text(confirm?.closest('[role="group"]')?.getAttribute('aria-labelledby') ?? null)).toBe('Disconnect Google?')
  })
})
