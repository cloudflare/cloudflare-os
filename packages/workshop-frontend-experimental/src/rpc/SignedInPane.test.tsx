// @vitest-environment jsdom
/* eslint-disable react/react-in-jsx-scope */
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { expect, it, vi } from 'vitest'
import { announceAccessSignIn } from './accessSession'
import { SignedInPane } from './SignedInPane'

vi.mock('./accessSession', () => ({ announceAccessSignIn: vi.fn<() => void>() }))

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

it('tells the app’s other pages, closes itself, and says so where it is kept open', async () => {
  const close = vi.spyOn(window, 'close').mockImplementation(() => {})
  const host = document.createElement('div')
  const root = createRoot(host)
  await act(async () => root.render(<SignedInPane />))

  expect(announceAccessSignIn).toHaveBeenCalledOnce()
  expect(close).toHaveBeenCalledOnce()
  expect(host.textContent).toContain('You’re signed in')
  await act(async () => root.unmount())
})
